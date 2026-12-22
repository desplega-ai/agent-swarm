/**
 * Boot installer of the built-in extensions (`builtin-groups.ts`), behind
 * `BUILTIN_EXTENSIONS_INSTALL` (experimental, off by default). Off: the boot seeders run as they
 * always did. On: the installer writes the same content as six `source: "builtin"` extensions, and
 * the four content seeders do not run on that boot.
 *
 * It never adopts an existing swarm: it only reports what an adoption would do
 * (`builtin-adopt.ts`). It runs only on a database with no swarm content, or on one that it set up
 * before (runbooks/extensions.md, "Boot installer of the built-in extensions").
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import { installExtensionWithAssets } from "../../extensions/lifecycle";
import { isEnvFlagEnabled } from "../../utils/env-flag";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { runAllSeeders, runSeeders } from "../seed";
import { agentFsProvisionSeeder } from "../seed/agent-fs-provision";
import { appsSeeder } from "../seed/apps-seeder";
import {
  isSeedSchedulesEnabled,
  isSeedScriptsEnabled,
  isSeedSkillsEnabled,
  isSeedWorkflowsEnabled,
} from "../seed/seed-toggle";
import { getStorage } from "../storage";
import { logBuiltinAdoption } from "./builtin-adopt";
import {
  type BuiltinCatalogEntry,
  composeBuiltinCatalog,
  selectBuiltinCatalogEntries,
} from "./builtin-catalog";
import { getExtensionByName, insertExtensionRun, listExtensions } from "./db";
import { REQUIRED_BUILTIN_EXTENSION_NAMES } from "./install-policy";

const LOG = "[builtin-extensions]";

/** What one boot did, by extension name. */
export type BuiltinInstallReport = {
  installed: string[];
  updated: string[];
  unchanged: string[];
  failed: string[];
  /** Not tried: a required extension failed first. */
  deferred: string[];
};

/** Land the built-in content at boot: through the installer when it may run, else the seeders. */
export async function seedBuiltInContent(): Promise<void> {
  const options = { scriptEmbeddingMode: "skip" } as const;
  if (!isEnvFlagEnabled("BUILTIN_EXTENSIONS_INSTALL", false)) {
    await runAllSeeders(options);
    return;
  }
  if (!(await mayInstall())) {
    // Before the seeders: they update the rows that the report compares.
    await logBuiltinAdoption();
    await runAllSeeders(options);
    return;
  }
  await runSeeders([agentFsProvisionSeeder], options);
  await installBuiltinExtensions();
  // An extension carries no apps: the Goals app comes from its seeder, after the scripts it wires.
  if (isSeedWorkflowsEnabled()) await runSeeders([appsSeeder], options);
}

/**
 * A fresh database holds no agent, task, script, skill, workflow, schedule, extension and no
 * record of a content seeder (`hasSwarmContent`). The content is read first: an installer in
 * another process commits an extension and its assets together, so whoever sees its assets also
 * sees its extension.
 */
async function mayInstall(): Promise<boolean> {
  if (!(await getStorage().repos.maintenance.hasSwarmContent())) return true;
  if ((await listExtensions()).some((extension) => extension.source === "builtin")) return true;
  console.warn(
    `${LOG} BUILTIN_EXTENSIONS_INSTALL is on, but this database already holds swarm content that the installer did not write. Existing swarms are not supported yet: the seeders run as before.`,
  );
  return false;
}

/** The asset kinds that the `SEED_<KIND>_ENABLED` switches leave on. */
function enabledSeedKinds(): Set<ExtensionAssetKind> {
  const kinds = new Set<ExtensionAssetKind>();
  if (isSeedScriptsEnabled()) kinds.add("script");
  if (isSeedSkillsEnabled()) kinds.add("skill");
  if (isSeedWorkflowsEnabled()) kinds.add("workflow");
  if (isSeedSchedulesEnabled()) kinds.add("schedule");
  return kinds;
}

async function builtinEntries(): Promise<BuiltinCatalogEntry[]> {
  const enabledKinds = enabledSeedKinds();
  const dialect = getStorage().capabilities.dbQueryDialect;
  return selectBuiltinCatalogEntries(
    await composeBuiltinCatalog({ dialect, enabledKinds }),
    enabledKinds,
  );
}

/**
 * Install or update each entry in order, one transaction for each, with no agent and no person as
 * its author, as the seeders write. Never throws for one entry: a failed entry keeps its previous
 * state, and the next boot tries again. The entries come required first, and a group uses assets
 * of itself and of the required group only (check:builtin-extension-groups), so a failed required
 * entry defers the ones after it.
 */
export async function installBuiltinExtensions(
  entries?: readonly BuiltinCatalogEntry[],
): Promise<BuiltinInstallReport> {
  const started = performance.now();
  const report: BuiltinInstallReport = {
    installed: [],
    updated: [],
    unchanged: [],
    failed: [],
    deferred: [],
  };
  let blockedBy: string | undefined;
  for (const entry of entries ?? (await builtinEntries())) {
    const { name } = entry.manifest;
    if (blockedBy) {
      report.deferred.push(name);
      await recordMissing(name, "deferred", `${blockedBy}, which it needs, was not installed`);
      continue;
    }
    try {
      report[await installEntry(entry)].push(name);
    } catch (error) {
      report.failed.push(name);
      if (entry.required) blockedBy = name;
      await recordMissing(name, "failed", error instanceof Error ? error.message : String(error));
    }
  }
  const missing = [...report.failed, ...report.deferred];
  const summary = `${LOG} installed=${report.installed.length} updated=${report.updated.length} unchanged=${report.unchanged.length} failed=${report.failed.length} deferred=${report.deferred.length} in ${Math.round(performance.now() - started)}ms`;
  if (missing.length === 0) console.log(summary);
  else
    console.error(`${summary}. Not up to date: ${missing.join(", ")}. The next boot tries again`);
  return report;
}

async function installEntry(
  entry: BuiltinCatalogEntry,
): Promise<"installed" | "updated" | "unchanged"> {
  const { isNew, contentDeduped, assets } = await installExtensionWithAssets({
    manifest: entry.manifest,
    files: entry.files,
    source: "builtin",
    builtinMeta: entry.metadata,
    activate: true,
    enableNew: true,
    changeReason: "Installed at boot",
  });
  const changes = {
    created: assets?.created.length ?? 0,
    updated: assets?.updated.length ?? 0,
    retired: assets?.deleted.length ?? 0,
    detached: assets?.detached.length ?? 0,
  };
  const changed = !contentDeduped || Object.values(changes).some((count) => count > 0);
  const outcome = isNew ? "installed" : changed ? "updated" : "unchanged";
  const counts = Object.entries({ ...changes, "user-modified": assets?.skipped.length ?? 0 });
  console.log(
    `${LOG} ${entry.manifest.name} ${outcome}: ${counts.map(([key, count]) => `${key}=${count}`).join(" ")}`,
  );
  return outcome;
}

/**
 * Say in the log and in the run log what this boot could not bring up to date. A run belongs to an
 * installed extension: the entry goes to the extension itself, or to a required one when a first
 * install failed. With neither installed, only the log has it.
 */
async function recordMissing(
  name: string,
  outcome: "failed" | "deferred",
  reason: string,
): Promise<void> {
  const message = scrubSecrets(reason);
  console.error(`${LOG} ${name} ${outcome}: ${message}`);
  try {
    for (const candidate of [name, ...REQUIRED_BUILTIN_EXTENSION_NAMES]) {
      const extension = await getExtensionByName(candidate);
      if (extension?.source !== "builtin") continue;
      await insertExtensionRun({
        extensionId: extension.id,
        version: extension.activeVersion,
        event: `lifecycle.boot-install.${outcome}`,
        action: "error",
        message,
        subject: name,
      });
      return;
    }
  } catch (error) {
    console.error(
      `${LOG} no run log entry for ${name}:`,
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}
