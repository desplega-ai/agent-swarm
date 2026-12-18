/**
 * File-based resource import (#2494). Called once at API boot, after the
 * built-in seeders. With no source configured it does nothing.
 *
 * Per source: load and validate the whole package (nothing is written when
 * any item fails), resolve ownership, run the kind seeders, install skill
 * assignments, and store assignments for agents that have not registered.
 * Every failure is logged and contained; boot always continues.
 */

import { runSeeder } from "../seed/runner";
import type { SeederResult } from "../seed/types";
import { getStorage } from "../storage";
import { ImportConfigError, loadImportSources } from "./config";
import { type ImportPackage, ImportPackageError, loadDirPackage } from "./dir-source";
import { fetchNpmPackage, type NpmSourceOptions } from "./npm-source";
import type { ImportSource } from "./schema";
import { installImportedSkills, prepareSeeders } from "./seeders";

export type ImportReport = {
  sourceId: string;
  /**
   * Why the import stopped. `fetch` (npm only) and `validate` write nothing:
   * resources from an earlier import stay as they are.
   */
  error?: string[];
  failedAt?: "fetch" | "validate" | "apply";
  results: SeederResult[];
  conflicts: string[];
  /** `agent <key>: ...` lines; resolved when that agent registers. */
  unresolved: string[];
  installed: number;
};

async function storePending(source: ImportSource, pkg: ImportPackage, keys: Set<string>) {
  const assets = getStorage().repos.assets;
  await getStorage().transaction(async () => {
    // Rewritten on every import, so an entry removed from the package drops out.
    await assets.deletePendingAssignmentsBySource(source.id);
    const now = new Date().toISOString();
    for (const agent of pkg.agents.filter((entry) => keys.has(entry.key))) {
      await assets.insertPendingAssignment({
        sourceId: source.id,
        agentKey: agent.key,
        agentId: agent.agentId,
        agentName: agent.agentName,
        instructions: agent.instructions?.text ?? null,
        instructionsHash: agent.instructions?.hash ?? null,
        skillKeys: JSON.stringify(agent.skills),
        now,
      });
    }
  });
}

/** Import one source. Never throws. `npm` overrides the registry and cache, for tests. */
export async function importSource(
  source: ImportSource,
  npm?: NpmSourceOptions,
): Promise<ImportReport> {
  const report: ImportReport = {
    sourceId: source.id,
    results: [],
    conflicts: [],
    unresolved: [],
    installed: 0,
  };
  let path: string;
  try {
    path = source.type === "npm" ? await fetchNpmPackage(source, npm) : source.path;
  } catch (error) {
    report.error = [(error as Error).message];
    report.failedAt = "fetch";
    return report;
  }
  let pkg: ImportPackage;
  try {
    pkg = await loadDirPackage({ path });
  } catch (error) {
    report.error =
      error instanceof ImportPackageError ? error.diagnostics : [(error as Error).message];
    report.failedAt = "validate";
    return report;
  }

  try {
    const prepared = await prepareSeeders(source, pkg);
    report.conflicts = prepared.conflicts;
    for (const seeder of prepared.seeders) {
      report.results.push(await runSeeder(seeder, { quiet: true }));
    }
    for (const { agentId, agent } of prepared.assignments) {
      const { installed, missing } = await installImportedSkills(source.id, agentId, agent.skills);
      report.installed += installed;
      if (missing.length > 0) {
        report.unresolved.push(`agent ${agent.key}: skills not imported: ${missing.join(", ")}`);
      }
    }
    await storePending(source, pkg, new Set(prepared.unresolved.map((agent) => agent.key)));
    for (const agent of prepared.unresolved) {
      report.unresolved.push(
        `agent ${agent.key}: not registered; applies when it registers (instructions: ${agent.instructions ? "yes" : "no"}, skills: ${agent.skills.length})`,
      );
    }
  } catch (error) {
    report.error = [(error as Error).message];
    report.failedAt = "apply";
  }
  return report;
}

function logReport(report: ImportReport): void {
  const tag = `[import:${report.sourceId}]`;
  if (report.error) {
    const headline = {
      fetch: "package not fetched, nothing imported:",
      validate: "package invalid, nothing imported:",
      apply: "import stopped after a write error:",
    };
    console.error(`${tag} ${headline[report.failedAt ?? "apply"]}`);
    for (const line of report.error) console.error(`${tag}   ${line}`);
  }
  for (const r of report.results) {
    if (
      r.created + r.updated + r.skippedUnchanged + r.skippedUserModified + r.failed.length ===
      0
    ) {
      continue;
    }
    const kind = r.kind.split(":").pop();
    console.log(
      `${tag} ${kind} created=${r.created} updated=${r.updated} unchanged=${r.skippedUnchanged} ` +
        `preserved=${r.skippedUserModified} failed=${r.failed.length}`,
    );
    for (const f of r.failed) console.error(`${tag} FAILED ${kind} ${f.key}: ${f.error}`);
  }
  if (report.installed > 0) console.log(`${tag} skill installs added=${report.installed}`);
  for (const line of report.conflicts) console.warn(`${tag} conflict ${line}`);
  for (const line of report.unresolved) console.warn(`${tag} unresolved ${line}`);
}

/** Boot entry point. Returns one report per configured source. */
export async function runImports(
  env: Record<string, string | undefined> = process.env,
): Promise<ImportReport[]> {
  let sources: ImportSource[];
  try {
    // The live env holds injected swarm_config rows; tokenEnv needs the deployment env value.
    const deploymentEnv =
      env === process.env ? (await import("../../http/core")).getDeploymentEnvValue : undefined;
    sources = await loadImportSources(env, deploymentEnv);
  } catch (error) {
    const lines = error instanceof ImportConfigError ? error.diagnostics : ["invalid config"];
    for (const line of lines) console.error(`[import] config ignored: ${line}`);
    return [];
  }
  const reports: ImportReport[] = [];
  for (const source of sources) {
    const report = await importSource(source);
    logReport(report);
    reports.push(report);
  }
  return reports;
}
