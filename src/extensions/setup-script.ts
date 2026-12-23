/**
 * The setup of an installation: `setup.script` once, as the extension, then the setup task
 * (runbooks/extensions.md, "Setup"). The script runs in the background, so an enable never waits
 * for it. `extensions.setupScript` holds its state. A run claims it with a compare-and-set and a
 * lease: concurrent enables and API processes start one run, and a run that a crash ended starts
 * again after the lease, at the next enable, API start or reload poll.
 */
import { extensionScriptRunWaitMs } from "@desplega/extensions/runtime-operations";
import { getExtensionById, getExtensionVersion } from "@/be/extensions/db";
import { parseStoredExtensionManifest } from "@/be/extensions/install-policy";
import { getScript } from "@/be/scripts/db";
import { getStorage } from "@/be/storage";
import type { Extension, ExtensionManifest, ExtensionSetupScript } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { ownScriptBinding, runOwnVerifiedScript } from "./managed-run";
import { createExtensionSetupTask, recordSetupRun } from "./setup-task";

/** The limit of a scheduled script, with the wait for a run slot. */
const TIMEOUT_MS = 60_000;
/** Longer than any run, so only a run whose API process is gone loses its claim. */
const LEASE_MS = TIMEOUT_MS + 30_000;
const MAX_ERROR_LENGTH = 2_000;

type SetupScript = NonNullable<NonNullable<ExtensionManifest["setup"]>["script"]>;

let shutdown = new AbortController();
let listening = Promise.withResolvers<void>();
const runs = new Set<Promise<void>>();

/** The script calls this API: a run that starts at boot waits until the server listens. */
export function setupScriptsMayRun(): void {
  listening.resolve();
}

/** True for a run whose API process stopped before it stored the result. */
export function isSetupScriptStale(state: Extension["setupScript"]): boolean {
  return state?.status === "running" && Date.parse(state.leaseUntil ?? "") <= Date.now();
}

function swap(id: string, from: Extension["setupScript"], to: ExtensionSetupScript | null) {
  const json = (state: Extension["setupScript"]) => (state ? JSON.stringify(state) : null);
  return getStorage().repos.extensions.swapSetupScript(id, json(from), json(to));
}

/**
 * Start what is left of the setup of an enabled extension. Never throws. With `retryFailed`
 * false, a failed script stays failed: the reload poll of another API process is no new enable.
 * Returns the ID of the script run when this call started one.
 */
export async function startExtensionSetup(
  id: string,
  retryFailed = true,
): Promise<string | undefined> {
  try {
    const record = await getExtensionById(id);
    if (!record?.enabled) return;
    const before = record.setupScript ?? null;
    if (before?.status === "completed") {
      await createExtensionSetupTask(id);
      return;
    }
    const version = await getExtensionVersion(id, record.activeVersion);
    if (!version) return;
    const script = parseStoredExtensionManifest(record.source, JSON.parse(version.manifestJson))
      .setup?.script;
    if (!script) {
      await createExtensionSetupTask(id);
      return;
    }
    if (before?.status === "running" && !isSetupScriptStale(before)) return;
    if (before?.status === "failed" && !retryFailed) return;
    const runId: string = crypto.randomUUID();
    const claim: ExtensionSetupScript = {
      status: "running",
      runId,
      leaseUntil: new Date(Date.now() + LEASE_MS).toISOString(),
    };
    if (!(await swap(id, before, claim))) return;
    const run = runSetupScript(record, script, claim)
      .catch((error) => logError(record.name, error))
      .finally(() => runs.delete(run));
    runs.add(run);
    return runId;
  } catch (error) {
    logError(id, error);
  }
}

async function runSetupScript(
  record: Extension,
  { name, args }: SetupScript,
  claim: ExtensionSetupScript,
): Promise<void> {
  const { signal } = shutdown;
  const { runId } = claim;
  await listening.promise;
  let error: string | undefined;
  try {
    const script = await getScript({ name, scope: "global" });
    if (!script) throw new Error(`script "${name}" was not found`);
    const verified = await ownScriptBinding(record.id, script);
    // Only the source the check verified runs: a write in between stored another version.
    if (verified.scriptContentHash !== script.contentHash) {
      throw new Error(`script "${name}" changed while the run started`);
    }
    const { output, ok } = await runOwnVerifiedScript(
      script,
      verified.binding,
      args ?? {},
      "other",
      { runId, timeoutMs: TIMEOUT_MS, waitMs: extensionScriptRunWaitMs(TIMEOUT_MS), signal },
    );
    if (!ok) {
      error =
        output.runtimeError?.message ||
        [output.error, output.stderr.trim()].filter(Boolean).join(": ") ||
        `exit code ${output.exitCode}`;
    }
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (error !== undefined && signal.aborted) {
    // This API stops: end the lease, so the next start or another API runs the script again.
    await swap(record.id, claim, { ...claim, leaseUntil: new Date().toISOString() });
    return;
  }
  error = error && scrubSecrets(error).slice(0, MAX_ERROR_LENGTH);
  const done: ExtensionSetupScript =
    error === undefined ? { status: "completed", runId } : { status: "failed", runId, error };
  // False after a disable or an uninstall, or when another run took over: that one decides.
  if (!(await swap(record.id, claim, done))) return;
  if (error === undefined) {
    await recordSetupRun(record, "setup-script", "continue", runId);
    await createExtensionSetupTask(record.id);
  } else {
    const message = `Setup script "${name}" failed: ${error}. Enable the extension again to retry.`;
    await recordSetupRun(record, "setup-script", "error", runId, message);
  }
}

/** A disable ends the credential of a run in progress: forget the run, the next enable starts one. */
export async function forgetSetupScriptRun(record: Extension): Promise<Extension> {
  if (record.setupScript?.status !== "running") return record;
  await swap(record.id, record.setupScript, null);
  return { ...record, setupScript: null };
}

/** Stop the runs of this process before the database closes. */
export async function stopSetupScripts(): Promise<void> {
  shutdown.abort();
  listening.resolve();
  await Promise.all(runs);
  shutdown = new AbortController();
  listening = Promise.withResolvers<void>();
}

function logError(extension: string, error: unknown): void {
  const message = scrubSecrets(error instanceof Error ? error.message : String(error));
  console.error(`[extensions] Setup of ${extension} failed: ${message}`);
}
