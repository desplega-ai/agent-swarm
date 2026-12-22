import {
  createConcurrencyGate,
  EXTENSION_CONCURRENT_SCRIPT_RUNS,
  TooManyScriptRunsError,
} from "@desplega/extensions/runtime-operations";
import { runScriptAsExtensionWithRunCredential } from "../be/scripts/run-credential";
import type { VerifiedScriptRun } from "../extensions/managed-run";
import type { RunScriptOutput } from "../scripts-runtime/loader";
import type { ScriptRecord } from "../types";
import type { ScriptRunProvenance } from "../utils/request-auth-context";

/**
 * The most run slots of one extension that its app actions and sync passes hold at once: half.
 * People and agents start these runs, so a flood of calls never takes the slots of its hooks,
 * workflows and schedules.
 */
export const EXTENSION_APP_SCRIPT_RUNS = EXTENSION_CONCURRENT_SCRIPT_RUNS / 2;

const appScriptRuns = createConcurrencyGate(EXTENSION_APP_SCRIPT_RUNS, 0);

/**
 * Run the package script of an app action or a sync source as its extension (`appScriptBinding`
 * in src/extensions/managed-run.ts), as a schedule runs it: the extension's grants, no agent, no
 * agent-fs, no file system, and secrets or connections only for an installation that moved from
 * legacy mode (`extensionScriptCredentials`). It never waits for a run slot: at the limit it
 * throws TooManyScriptRunsError at once. `onSlot` runs in the slot, before the credential.
 */
export async function runAppScriptAsExtension(
  verified: VerifiedScriptRun,
  script: Pick<ScriptRecord, "source" | "executor">,
  args: unknown,
  provenance: ScriptRunProvenance,
  onSlot?: () => Promise<void>,
): Promise<RunScriptOutput> {
  let started = false;
  try {
    return await appScriptRuns.run(verified.binding.extensionId, () => {
      started = true;
      return runScriptAsExtensionWithRunCredential(
        { source: script.source, args, fsMode: "none", executor: script.executor },
        verified.binding,
        provenance,
        "other",
        onSlot ? { onSlot: () => onSlot() } : {},
      );
    });
  } catch (error) {
    if (started || !(error instanceof TooManyScriptRunsError)) throw error;
    throw new TooManyScriptRunsError(
      `Too many runs: app actions and syncs may hold at most ${EXTENSION_APP_SCRIPT_RUNS} of the ${EXTENSION_CONCURRENT_SCRIPT_RUNS} script run slots of an extension at once. Wait for a run to end.`,
    );
  }
}
