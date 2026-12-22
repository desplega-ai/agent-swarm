/**
 * Boot installer of the built-in extensions (`builtin-groups.ts`), behind
 * `BUILTIN_EXTENSIONS_INSTALL` (experimental, off by default). Off: the boot seeders run as they
 * always did. On: the installer writes the same content as six `source: "builtin"` extensions. On
 * a swarm that the seeders set up, each extension first adopts the rows that are there
 * (`builtin-adopt.ts`).
 *
 * One rule keeps the two writers apart, with the switch on or off: the seeders never write an
 * asset that a built-in extension tracks. They write the rest: all content of a swarm with no
 * built-in extension, and the content of an extension that could not be installed.
 * runbooks/extensions.md, "Boot installer of the built-in extensions", has the rules.
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import type { ExtensionAssetRow } from "@desplega/storage";
import { installExtensionWithAssets } from "../../extensions/lifecycle";
import { isEnvFlagEnabled } from "../../utils/env-flag";
import { scrubSecrets } from "../../utils/secret-scrubber";
import {
  buildSeeders,
  getSeedState,
  recordSeedState,
  runAllSeeders,
  runSeeders,
  type Seeder,
  type SeederResult,
  type SeederRunOptions,
} from "../seed";
import { agentFsProvisionSeeder } from "../seed/agent-fs-provision";
import {
  isSeedSchedulesEnabled,
  isSeedScriptsEnabled,
  isSeedSkillsEnabled,
  isSeedWorkflowsEnabled,
} from "../seed/seed-toggle";
import { getStorage } from "../storage";
import { isPristine, listAssetRows, trackedAssetLive } from "./assets";
import { type AdoptionItem, adoptSeededAssets, logAdoption } from "./builtin-adopt";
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

/** Land the built-in content at boot: through the installer when the switch is on, else the seeders. */
export async function seedBuiltInContent(): Promise<void> {
  const options = { scriptEmbeddingMode: "skip" } as const;
  if (!isEnvFlagEnabled("BUILTIN_EXTENSIONS_INSTALL", false)) {
    await seedBesideBuiltins(options);
    return;
  }
  await runSeeders([agentFsProvisionSeeder], options);
  try {
    await installBuiltinExtensions();
  } finally {
    const content = buildSeeders().filter((seeder) => seeder !== agentFsProvisionSeeder);
    await runSeeders(await withoutTracked(content, await builtinAssetRows()), options);
  }
}

/**
 * Run the seeders with no install. An asset that a built-in extension tracks stays as it is: a
 * seeder's update would take away the proof that the swarm shipped its content
 * (`isVerifiedBuiltinAsset`), and its runs would be refused. With no built-in extension, this is
 * `runAllSeeders`.
 */
export async function seedBesideBuiltins(options?: SeederRunOptions): Promise<SeederResult[]> {
  const tracked = await builtinAssetRows();
  if (tracked.size === 0) return await runAllSeeders(options);
  console.warn(
    `${LOG} the built-in extensions are installed, so their ${tracked.size} assets keep the version they have and the seeders skip them. Set BUILTIN_EXTENSIONS_INSTALL=true to update them, or see "Turn the switch off" in runbooks/extensions.md`,
  );
  await recordInstalledSeeds(tracked);
  return await runSeeders(await withoutTracked(buildSeeders(), tracked), options);
}

/** The tracking rows of every built-in extension, by `kind:name`. */
async function builtinAssetRows(): Promise<Map<string, ExtensionAssetRow>> {
  const rows = new Map<string, ExtensionAssetRow>();
  for (const { id, source } of await listExtensions()) {
    if (source !== "builtin") continue;
    for (const row of await listAssetRows(id)) rows.set(`${row.kind}:${row.name}`, row);
  }
  return rows;
}

/**
 * `seeders` without the items in `tracked`. One with nothing left stays only for its `retire`. A
 * kind with nothing tracked runs as it is: the app seeder reads the scripts that this boot seeds.
 */
async function withoutTracked(
  seeders: readonly Seeder[],
  tracked: ReadonlyMap<string, ExtensionAssetRow>,
): Promise<Seeder[]> {
  const kinds = new Set<string>([...tracked.values()].map((row) => row.kind));
  const result: Seeder[] = [];
  for (const seeder of seeders) {
    if (!kinds.has(seeder.kind)) {
      result.push(seeder);
      continue;
    }
    const items = (await seeder.items()).filter(({ key }) => !tracked.has(`${seeder.kind}:${key}`));
    if (items.length > 0 || seeder.retire) result.push({ ...seeder, items: () => items });
  }
  return result;
}

/**
 * Record in `seed_state` the content that the built-in extensions wrote. When an operator then
 * deletes the extensions, the seeders see their own content and update it, not a user's edit.
 */
async function recordInstalledSeeds(
  tracked: ReadonlyMap<string, ExtensionAssetRow>,
): Promise<void> {
  for (const seeder of buildSeeders()) {
    for (const item of await seeder.items()) {
      const row = tracked.get(`${seeder.kind}:${item.key}`);
      const live = row?.state === "managed" ? await trackedAssetLive(row) : null;
      if (!row || !live || !isPristine(row, live)) continue;
      const hash = await seeder.upstreamHash(item, { seededParams: true });
      if (!hash || (await getSeedState(seeder.kind, item.key))?.seededHash === hash) continue;
      await recordSeedState(seeder.kind, item.key, hash);
    }
  }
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
 * entry defers the ones after it. A conflict in `swarm-core` thus stops the whole adoption: the
 * swarm stays a seeded one until an operator resolves it.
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
  let adoption: AdoptionItem[] = [];
  const { isNew, contentDeduped, assets } = await installExtensionWithAssets({
    manifest: entry.manifest,
    files: entry.files,
    source: "builtin",
    builtinMeta: entry.metadata,
    activate: true,
    enableNew: true,
    changeReason: "Installed at boot",
    beforeAssets: async (installed) => {
      adoption = await adoptSeededAssets(installed.extension, installed.isNew);
    },
  });
  logAdoption(entry.manifest.name, adoption);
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
    if ((await getExtensionByName(name))?.source !== "builtin") {
      console.error(`${LOG} ${name} is not installed: the seeders keep serving its content`);
    }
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
