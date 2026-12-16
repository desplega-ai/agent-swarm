import {
  type BuiltinWorkflowFile,
  composeBuiltinCatalog as composeFromSources,
} from "@desplega/extensions/builtin-composer";
import { BUILTIN_GROUPS, type BuiltinGroup } from "@desplega/extensions/builtin-groups";
import type { TrustedBuiltinEntry } from "@desplega/extensions/install-policy";
import pkg from "../../../package.json";
import type { ExtensionWorkflowFile } from "../../types";
import { loadSeedScheduleTemplates, scheduleAsset } from "../seed/schedules-seeder";
import { loadSeedWorkflowTemplates, type SeedWorkflow } from "../seed/workflows-seeder";
import { SEED_SCRIPTS } from "../seed-scripts";
import { loadSeedSkills, RETIRED_SEED_SKILLS } from "../seed-skills";

// A strict workflow file cannot accept extra keys from the composer.
type WorkflowFile<
  T extends ExtensionWorkflowFile & Record<Exclude<keyof T, keyof ExtensionWorkflowFile>, never>,
> = T;
export type BuiltinWorkflowPayload = WorkflowFile<BuiltinWorkflowFile<SeedWorkflow>>;

/** Compose embedded sources without database reads or environment-dependent filtering. */
export async function composeBuiltinCatalog(
  groups: readonly BuiltinGroup[] = BUILTIN_GROUPS,
): Promise<TrustedBuiltinEntry[]> {
  return composeFromSources(
    {
      version: pkg.version,
      scripts: SEED_SCRIPTS,
      workflows: loadSeedWorkflowTemplates(),
      schedules: loadSeedScheduleTemplates(),
      skills: await loadSeedSkills(),
      retiredSkills: RETIRED_SEED_SKILLS,
      scheduleAsset,
    },
    groups,
  );
}
