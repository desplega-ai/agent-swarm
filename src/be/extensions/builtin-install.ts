import { BUILTIN_GROUPS, type BuiltinGroup } from "@desplega/extensions/builtin-groups";
import { SEEDED_ASSET_KINDS, selectedBuiltinKinds } from "@desplega/extensions/install-policy";
import { installBuiltinExtension } from "../../extensions/lifecycle";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { formatLogToken } from "../agent-history";
import { agentFsProvisionSeeder } from "../seed/agent-fs-provision";
import { runSeeder } from "../seed/runner";
import { type AssetRef, type BuiltinAssetCounts, emptyBuiltinAssetCounts } from "./assets";
import { composeBuiltinCatalog } from "./builtin-catalog";
import { finishSeedAdoption } from "./builtin-progress";

export interface BuiltinExtensionsBootStatus {
  enabled: boolean;
  degraded: boolean;
  requiredFailures: string[];
}

let bootStatus: BuiltinExtensionsBootStatus = {
  enabled: true,
  degraded: false,
  requiredFailures: [],
};

/** Return trusted group names only. Diagnostics remain in the scrubbed boot log. */
export function getBuiltinExtensionsBootStatus(): BuiltinExtensionsBootStatus {
  return { ...bootStatus, requiredFailures: [...bootStatus.requiredFailures] };
}

function failedCounts(group: BuiltinGroup): BuiltinAssetCounts {
  const counts = emptyBuiltinAssetCounts();
  const selected = selectedBuiltinKinds({});
  const names = {
    script: group.scripts,
    workflow: group.workflows,
    schedule: group.schedules,
    skill: group.skills,
  };
  for (const kind of selected) counts[kind].failed = names[kind].length;
  return counts;
}

function logCounts(
  group: BuiltinGroup,
  counts: BuiltinAssetCounts,
  deferred: readonly AssetRef[] = [],
): void {
  for (const kind of SEEDED_ASSET_KINDS) {
    const count = counts[kind];
    // The deferred count repeats on each boot. Name the assets, so that the operator can act.
    const names = deferred
      .filter((item) => item.kind === kind)
      .map((item) => formatLogToken(item.name));
    console.log(
      scrubSecrets(
        `[builtin:${group.name}:${kind}] created=${count.created} updated=${count.updated} ` +
          `unchanged=${count.unchanged} replaced=${count.replaced} retired=${count.retired} ` +
          `deferred=${count.deferred} failed=${count.failed}` +
          (names.length ? ` deferredAssets=${names.join(",")}` : ""),
      ),
    );
  }
}

/** Share boot and CLI behavior. The CLI must report optional package and provisioning failures too. */
export async function runBuiltinExtensionsAtBoot(): Promise<boolean> {
  let provisionFailed = false;
  bootStatus = { enabled: true, degraded: false, requiredFailures: [] };
  try {
    const provision = await runSeeder(agentFsProvisionSeeder, { quiet: true });
    console.log(
      `[seed:${provision.kind}] created=${provision.created} updated=${provision.updated} ` +
        `unchanged=${provision.skippedUnchanged} preserved=${provision.skippedUserModified} ` +
        `retired=${provision.retired} failed=${provision.failed.length}`,
    );
    provisionFailed = provision.failed.length > 0;
    for (const failure of provision.failed)
      console.error(
        scrubSecrets(`[seed:agent-fs-provision] FAILED ${failure.key}: ${failure.error}`),
      );
  } catch (error) {
    provisionFailed = true;
    console.error(scrubSecrets(`[seed:agent-fs-provision] FAILED: ${errorText(error)}`));
  }

  if (!selectedBuiltinKinds({}).length) {
    for (const group of BUILTIN_GROUPS) logCounts(group, emptyBuiltinAssetCounts());
    return !provisionFailed;
  }

  let failed = false;
  // The checked catalog declares core first. All cross-group dependencies target core.
  for (const group of BUILTIN_GROUPS) {
    try {
      const [entry] = await composeBuiltinCatalog([group]);
      if (!entry) throw new Error("The built-in catalog entry is missing");
      const result = await installBuiltinExtension(entry);
      logCounts(group, result.counts, result.deferred);
      for (const { kind, name } of result.replacements)
        console.log(scrubSecrets(`[builtin:${group.name}:${kind}] preserved user copy ${name}`));
      if (
        group.required &&
        Object.values(result.counts).some((count) => count.failed || count.deferred)
      )
        bootStatus.requiredFailures.push(group.name);
    } catch (error) {
      failed = true;
      logCounts(group, failedCounts(group));
      console.error(scrubSecrets(`[builtin:${group.name}] FAILED: ${errorText(error)}`));
      if (group.required) bootStatus.requiredFailures.push(group.name);
    }
  }
  if (!failed) {
    try {
      await finishSeedAdoption();
    } catch (error) {
      console.error(scrubSecrets(`[builtin] Cannot record adoption progress: ${errorText(error)}`));
      bootStatus.degraded = true;
    }
  }
  bootStatus.degraded ||= bootStatus.requiredFailures.length > 0;
  return !failed && !provisionFailed && !bootStatus.degraded;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
