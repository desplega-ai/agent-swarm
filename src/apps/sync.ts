import { TooManyScriptRunsError } from "@desplega/extensions/runtime-operations";
import * as z from "zod";
import {
  deleteKv,
  getAllTasks,
  getKv,
  recordInlineScriptRun,
  type TaskFilters,
  upsertKv,
} from "../be/db";
import { isScriptConnectionReachable } from "../be/script-connections";
import { buildScriptCredentialBindingsWithFailures } from "../be/script-credential-broker";
import { getScriptById } from "../be/scripts/db";
import { runSavedScriptAsAgent } from "../be/scripts/run-saved";
import { getStorage } from "../be/storage";
import type { VerifiedScriptRun } from "../extensions/managed-run";
import { EXTENSION_SCRIPT_NOT_RUNNABLE, extensionActorId } from "../extensions/principal";
import { withSpan } from "../otel";
import { type AgentTask, AgentTaskStatusSchema, type ScriptRecord } from "../types";
import { createSweepScrubber, scrubObject, scrubSecrets } from "../utils/secret-scrubber";
import {
  type AppDefinition,
  type AppValidationIssue,
  type ColumnDef,
  isValidColumnValue,
  type ModelDef,
  type SourceDef,
  type SourceTransform,
} from "./definition";
import { runAppScriptAsExtension } from "./extension-script";
import {
  type AppRow,
  type AppRowPatch,
  appExists,
  appsNamespace,
  createAppRowUnlocked,
  listAllAppRowsForMigrationUnlocked,
  patchAppRowsUnlocked,
  withMutationLock,
  yieldToEventLoop,
} from "./row-store";
import { type AppRecord, appDefinitionNeedsRepair, getApp } from "./store";
import { resolveSyncRunAs } from "./sync-run-as";

/** One record a source pull produced: an identity plus its raw field bag. */
export type SourceRecord = { key: string; fields: Record<string, unknown> };

/**
 * `complete: false` means the pull window may have missed records, so the
 * caller must NOT sweep unseen rows stale.
 */
export type PullResult = { records: SourceRecord[]; complete: boolean; warnings: string[] };

export type SyncPassResult = {
  model: string;
  source: string;
  connector: "script" | "swarm-tasks";
  pulled: number;
  created: number;
  updated: number;
  refreshed: number;
  /** Source-owned rows this pass wrote nothing to: unseen and already stale, or unseen with the sweep skipped. */
  unchanged: number;
  markedStale: number;
  staleSweepSkipped?: boolean;
  warnings: string[];
  durationMs: number;
  invokedBy?: string;
  error?: string;
  /**
   * `too_many_runs`: the extension had no free run slot, so the package script did not start.
   * Set only by the pass itself, never from script output.
   */
  code?: "too_many_runs";
  /** Set together when single-flight short-circuited this trigger — no pull, no writes. */
  skipped?: true;
  alreadyRunning?: true;
};

/**
 * `ok` is false when any pass errored, or when the request never resolved to a
 * runnable pair — in which case `passes` is empty and `issues` carries
 * path-bearing reasons the doors (HTTP 400 / `toolErr`) can render verbatim.
 */
export type AppSyncResult = {
  ok: boolean;
  passes: SyncPassResult[];
  issues?: AppValidationIssue[];
  /**
   * `extension_script_not_runnable`: a selected source names a principal-mode package script
   * that cannot run as its extension (`appScriptBinding`). No pass ran.
   */
  code?: typeof EXTENSION_SCRIPT_NOT_RUNNABLE;
};

/** Last-pass state per pair. No history — the current state is the whole story. */
export type AppSyncStatus = {
  lastStartedAt: string;
  lastFinishedAt: string;
  ok: boolean;
  created: number;
  updated: number;
  refreshed: number;
  markedStale: number;
  error?: string;
};

const MAX_PULL_RECORDS = 500;
const MAX_PASS_WARNINGS = 20;
const MAX_TASK_LIMIT = 200;
const DEFAULT_TASK_LIMIT = 100;
const MAX_TASK_PROMPT_CHARS = 1000;
const MAX_ERROR_DETAIL_CHARS = 500;

/** A pass failure with a message meant for an operator; never carries row churn. */
class SyncPassError extends Error {
  constructor(
    message: string,
    readonly code?: SyncPassResult["code"],
  ) {
    super(message);
    this.name = "SyncPassError";
  }
}

/** Transform could not produce a value for this column — the column goes null. */
class TransformError extends Error {}

function warn(warnings: string[], message: string): void {
  // Hard cap: a broken source must not turn one pass into an unbounded payload.
  if (warnings.length < MAX_PASS_WARNINGS) warnings.push(message);
}

// ---------------------------------------------------------------------------
// Sync status (KV)
// ---------------------------------------------------------------------------

/**
 * Full KV path is `apps:<appId>:sync-status:<model>:<source>` — the reserved
 * `apps:*` namespace plus this key. Writes go through the row-store's own
 * internal KV path (`src/be/db`), which the generic KV choke points guard.
 */
function syncStatusKey(model: string, source: string): string {
  return `sync-status:${model}:${source}`;
}

async function writeSyncStatus(
  appId: string,
  pass: SyncPassResult,
  lastStartedAt: string,
): Promise<void> {
  // A pass can outlive its app: deletion purges the apps:<id> namespace while
  // a pull is in flight, and writing here would resurrect it as an orphan.
  if (!(await getApp(appId))) return;
  const status: AppSyncStatus = {
    lastStartedAt,
    lastFinishedAt: new Date().toISOString(),
    ok: pass.error === undefined,
    created: pass.created,
    updated: pass.updated,
    refreshed: pass.refreshed,
    markedStale: pass.markedStale,
    ...(pass.error === undefined ? {} : { error: pass.error }),
  };
  await upsertKv({
    namespace: appsNamespace(appId),
    key: syncStatusKey(pass.model, pass.source),
    value: status,
    valueType: "json",
  });
}

/** Last completed pass for a pair, or null when none has run. */
export async function getAppSyncStatus(
  appId: string,
  model: string,
  source: string,
): Promise<AppSyncStatus | null> {
  const entry = await getKv(appsNamespace(appId), syncStatusKey(model, source));
  const value = entry?.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as AppSyncStatus;
}

/**
 * Every declared (model x source) pair's last-pass status, keyed
 * `<model>:<source>` — the per-source freshness surface the app payload and
 * `app-get` expose so UI/agents can render "last synced / last error".
 */
export async function collectAppSyncStatus(appId: string): Promise<Record<string, AppSyncStatus>> {
  const statuses: Record<string, AppSyncStatus> = {};
  const app = await getApp(appId);
  if (!app || appDefinitionNeedsRepair(app)) return statuses;
  for (const [modelName, model] of Object.entries(app.definition.models)) {
    for (const sourceName of Object.keys(model.sources ?? {})) {
      const status = await getAppSyncStatus(appId, modelName, sourceName);
      if (status) statuses[`${modelName}:${sourceName}`] = status;
    }
  }
  return statuses;
}

/**
 * Delete the per-pair status for every (model x source) whose pull or
 * projection dependencies changed between two definitions, or whose pair is
 * gone: the stored freshness described the OLD configuration, and presenting
 * it for the new one would claim a pass that never ran.
 */
export async function invalidateChangedSyncStatus(
  appId: string,
  previous: AppDefinition | undefined,
  next: AppDefinition,
): Promise<void> {
  if (!previous) return;
  for (const [modelName, oldModel] of Object.entries(previous.models)) {
    for (const [sourceName, oldSource] of Object.entries(oldModel.sources ?? {})) {
      const nextModel = next.models[modelName];
      const nextSource = nextModel?.sources?.[sourceName];
      const unchanged =
        nextModel !== undefined &&
        nextSource !== undefined &&
        pairFingerprint(nextModel, sourceName, nextSource) ===
          pairFingerprint(oldModel, sourceName, oldSource);
      if (!unchanged) await deleteKv(appsNamespace(appId), syncStatusKey(modelName, sourceName));
    }
  }
}

// ---------------------------------------------------------------------------
// Pull: script connector
// ---------------------------------------------------------------------------

/**
 * The canonical sync-script contract: a bare array is a complete snapshot;
 * the object form may declare an incomplete window.
 */
const SourceRecordSchema = z.object({
  key: z.union([z.string().min(1), z.number()]).transform(String),
  fields: z.record(z.string(), z.unknown()),
});

const PullPayloadSchema = z.union([
  z.array(SourceRecordSchema),
  z.object({ records: z.array(SourceRecordSchema), complete: z.boolean().optional() }),
]);

function scriptFailure(output: {
  exitCode: number;
  error?: string;
  runtimeError?: { name: string; message: string };
  stderr: string;
}): string | undefined {
  if (output.exitCode === 0 && !output.error && !output.runtimeError) return undefined;
  const base = output.runtimeError
    ? `${output.runtimeError.name}: ${output.runtimeError.message}`
    : (output.error ?? `script exited with code ${output.exitCode}`);
  // stderr is a prime secret carrier — scrub BEFORE truncating, or a secret
  // straddling the cap loses its suffix and defeats exact-value redaction.
  const stderr = scrubSecrets(output.stderr).trim().slice(0, MAX_ERROR_DETAIL_CHARS);
  return stderr.length > 0 ? `${base} — ${stderr}` : base;
}

function parsePullPayload(payload: unknown, warnings: string[]): PullResult {
  const parsed = PullPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new SyncPassError(
      `source script returned an invalid payload — expected Array<{key, fields}> or {records, complete?} (${detail})`,
    );
  }
  // A bare array is a complete snapshot by contract.
  let records = Array.isArray(parsed.data) ? parsed.data : parsed.data.records;
  let complete = Array.isArray(parsed.data) ? true : (parsed.data.complete ?? true);
  if (records.length > MAX_PULL_RECORDS) {
    warn(
      warnings,
      `source returned ${records.length} records; truncated to the ${MAX_PULL_RECORDS}-record cap and the stale sweep is skipped`,
    );
    records = records.slice(0, MAX_PULL_RECORDS);
    complete = false;
  }
  return { records, complete, warnings };
}

async function pullFromScript(args: {
  appId: string;
  model: string;
  sourceName: string;
  source: Extract<SourceDef, { connector: "script" }>;
  buildCredentials?: typeof buildScriptCredentialBindingsWithFailures;
}): Promise<PullResult> {
  const warnings: string[] = [];
  const { source } = args;
  // Per-phase spans (no-ops when OTel is off) so SigNoz shows where an app-sync
  // pass spends its time before the script itself runs.
  const script = await withSpan("app.sync.getScript", () => getScriptById(source.scriptId));
  if (!script) throw new SyncPassError(`script "${source.scriptId}" not found`);
  const input = {
    ...source.args,
    app: { id: args.appId },
    model: args.model,
    source: args.sourceName,
    ...(source.connection ? { connection: source.connection } : {}),
  };
  // Before the run identity: package code never runs as the Lead or the script's old creator.
  // Lazy: the managed-run module imports the asset module, which imports the scheduler.
  const { appScriptBinding } = await import("../extensions/managed-run");
  const extension = await appScriptBinding(args.appId, script, "sync source");
  if (extension && "refusal" in extension) {
    throw new SyncPassError(`${EXTENSION_SCRIPT_NOT_RUNNABLE}: ${extension.refusal}`);
  }
  if (extension) return await pullAsExtension(extension, script, source, input, args.appId);
  const agentId = await withSpan("app.sync.resolveRunAs", () => resolveSyncRunAs(script));

  // Re-run the definition-time connection check at runtime: a connection
  // disabled after the write must fail the pass before the script is invoked.
  if (source.connection !== undefined) {
    if (!(await isScriptConnectionReachable(source.connection, { agentId }))) {
      throw new SyncPassError(
        `connection "${source.connection}" not found or disabled for the sync run-as identity`,
      );
    }
  }

  // runSavedScriptAsAgent is the entire credential story: egress secrets,
  // ctx.api.<slug> and ctx.mcp.<slug> for this identity. The engine never
  // reads, resolves, or forwards secret material.
  const output = await runSavedScriptAsAgent(
    { script, agentId, input },
    args.buildCredentials ? { buildCredentials: args.buildCredentials } : {},
  );
  const failure = scriptFailure(output);
  if (failure) throw new SyncPassError(failure);
  return parsePullPayload(output.result, warnings);
}

/**
 * A pull of a package script that its extension runs (`appScriptBinding`). The pass never waits
 * for a run slot: a scheduled sync holds one of the scheduler's few fire slots, which every
 * schedule shares, so a full extension fails the pass at once, with an error that starts with
 * `too_many_runs`. The run is recorded with the extension as its actor, as a scheduled run is.
 */
async function pullAsExtension(
  verified: VerifiedScriptRun,
  script: ScriptRecord,
  source: Extract<SourceDef, { connector: "script" }>,
  input: Record<string, unknown>,
  appId: string,
): Promise<PullResult> {
  // The run has no agent to check the connection against (install refuses this source).
  if (source.connection !== undefined) {
    throw new SyncPassError(
      `connection "${source.connection}": a sync source that runs a package script as its extension cannot use a connection`,
    );
  }
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  let output: Awaited<ReturnType<typeof runAppScriptAsExtension>>;
  try {
    output = await runAppScriptAsExtension(verified, script, input, { sourceScriptRunId: runId });
  } catch (error) {
    if (error instanceof TooManyScriptRunsError) {
      throw new SyncPassError(`${error.code}: ${error.message}`, "too_many_runs");
    }
    throw error;
  }
  const failure = scriptFailure(output);
  // Observability only: a failed write never changes the pass.
  await recordInlineScriptRun({
    id: runId,
    agentId: extensionActorId(verified.binding),
    scriptName: script.name,
    source: `// Sync run of '${script.name}' v${script.version} (global, contentHash ${script.contentHash}) by its extension.\n`,
    args: { app: { id: appId }, model: input.model, source: input.source },
    status: failure ? "failed" : "completed",
    ...(failure ? { error: scrubSecrets(failure) } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
  }).catch(() => {});
  if (failure) throw new SyncPassError(failure);
  return parsePullPayload(output.result, []);
}

// ---------------------------------------------------------------------------
// Pull: swarm-tasks connector
// ---------------------------------------------------------------------------

const TASK_CONFIG_KEYS = new Set([
  "status",
  "agentId",
  "tags",
  "assetKey",
  "limit",
  "includeHeartbeat",
]);

function commaList(value: unknown): string[] {
  return String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function taskLimit(raw: unknown, warnings: string[]): number {
  if (raw === undefined) return DEFAULT_TASK_LIMIT;
  const parsed = Math.trunc(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) {
    warn(
      warnings,
      `config.limit "${String(raw)}" is not a positive integer; using ${DEFAULT_TASK_LIMIT}`,
    );
    return DEFAULT_TASK_LIMIT;
  }
  if (parsed > MAX_TASK_LIMIT) {
    warn(
      warnings,
      `config.limit ${parsed} exceeds the ${MAX_TASK_LIMIT} cap; using ${MAX_TASK_LIMIT}`,
    );
    return MAX_TASK_LIMIT;
  }
  return parsed;
}

function taskRecord(task: AgentTask): SourceRecord {
  return {
    key: task.id,
    fields: {
      id: task.id,
      status: task.status,
      // Scrub BEFORE truncating: a secret straddling the cap would otherwise
      // lose its suffix and defeat exact-value redaction downstream.
      prompt: scrubSecrets(task.task).slice(0, MAX_TASK_PROMPT_CHARS),
      source: task.source,
      agentId: task.agentId,
      tags: task.tags,
      priority: task.priority,
      createdAt: task.createdAt,
      updatedAt: task.lastUpdatedAt,
      vcsProvider: task.vcsProvider,
      vcsNumber: task.vcsNumber,
      vcsUrl: task.vcsUrl,
      vcsAuthor: task.vcsAuthor,
    },
  };
}

async function pullFromSwarmTasks(
  source: Extract<SourceDef, { connector: "swarm-tasks" }>,
  invokedBy?: string,
): Promise<PullResult> {
  const warnings: string[] = [];
  const config = source.config ?? {};
  for (const key of Object.keys(config)) {
    if (!TASK_CONFIG_KEYS.has(key)) {
      warn(
        warnings,
        `config key "${key}" is not supported by the swarm-tasks connector and was ignored`,
      );
    }
  }

  const limit = taskLimit(config.limit, warnings);
  const filters: TaskFilters = {
    limit,
    includeHeartbeat: config.includeHeartbeat === true || config.includeHeartbeat === "true",
  };

  if (config.status !== undefined) {
    const statuses = commaList(config.status).map((token) => {
      const parsed = AgentTaskStatusSchema.safeParse(token);
      if (!parsed.success) throw new SyncPassError(`config.status: unknown task status "${token}"`);
      return parsed.data;
    });
    // Fail CLOSED like agentId/assetKey: an empty filter silently dropping
    // would widen a previously scoped pull to the whole pool.
    if (statuses.length === 0) {
      throw new SyncPassError(
        `config.status must name at least one task status, got ${JSON.stringify(config.status)}`,
      );
    }
    filters.status = statuses;
  }
  // Scoping config fails CLOSED: silently dropping a malformed filter would
  // widen the pull to the whole task pool.
  if (config.agentId !== undefined) {
    if (typeof config.agentId !== "string" || config.agentId.trim().length === 0) {
      throw new SyncPassError(
        `config.agentId must be a non-empty string, got ${JSON.stringify(config.agentId)}`,
      );
    }
    filters.agentId = config.agentId.trim();
  }
  if (config.tags !== undefined) {
    const tags = commaList(config.tags);
    if (tags.length === 0) {
      throw new SyncPassError(
        `config.tags must name at least one tag, got ${JSON.stringify(config.tags)}`,
      );
    }
    filters.tags = tags;
  }
  if (config.assetKey !== undefined) {
    if (typeof config.assetKey !== "string" || config.assetKey.trim().length === 0) {
      throw new SyncPassError(
        `config.assetKey must be a non-empty string, got ${JSON.stringify(config.assetKey)}`,
      );
    }
    filters.keyPrefix = config.assetKey.trim();
  }

  // Mirror the get-tasks surface: a user principal is hard-scoped to tasks it
  // requested. A scoped window can never confirm absence outside that scope,
  // so the pull always reports incomplete and the stale sweep stays off.
  const scopedUserId = invokedBy?.startsWith("user:") ? invokedBy.slice("user:".length) : undefined;
  if (scopedUserId !== undefined) {
    filters.requestedByUserId = scopedUserId;
    warn(warnings, "pull scoped to tasks requested by the invoking user");
  }

  const records = (await getAllTasks(filters)).map(taskRecord);
  // A full page means the window may have cut records off.
  return { records, complete: scopedUserId === undefined && records.length < limit, warnings };
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

function getByDottedPath(fields: Record<string, unknown>, path: string): unknown {
  let value: unknown = fields;
  for (const segment of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function applyTransform(value: unknown, transform: SourceTransform | undefined): unknown {
  if (value === undefined || value === null) return null;
  switch (transform) {
    case undefined:
      return value;
    case "lower":
      return String(value).toLowerCase();
    case "upper":
      return String(value).toUpperCase();
    case "slug":
      return slugify(String(value));
    case "cents": {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) throw new TransformError(`"${String(value)}" is not a number`);
      return Math.round(numeric * 100);
    }
    case "date-parse": {
      const date = new Date(typeof value === "number" ? value : String(value));
      if (Number.isNaN(date.getTime()))
        throw new TransformError(`"${String(value)}" is not a date`);
      return date.toISOString();
    }
  }
}

function projectRecord(args: {
  record: SourceRecord;
  bindings: Array<[string, ColumnDef]>;
  joinKey: string;
  warnings: string[];
}): Record<string, unknown> {
  const values: Record<string, unknown> = { [args.joinKey]: args.record.key };
  for (const [name, column] of args.bindings) {
    const binding = column.source;
    if (!binding) continue;
    const raw = getByDottedPath(args.record.fields, binding.field);
    let value: unknown;
    try {
      value = applyTransform(raw, binding.transform);
    } catch (error) {
      warn(
        args.warnings,
        `column "${name}": transform "${binding.transform}" failed — ${error instanceof Error ? error.message : String(error)}`,
      );
      value = null;
    }
    // Projections are pre-validated with the row store's own kind check so one
    // bad field nulls one column instead of throwing mid-reconcile and leaving
    // the pass half-applied.
    if (value !== null && !isValidColumnValue(column, value)) {
      warn(
        args.warnings,
        `column "${name}": field "${binding.field}" produced a value that is not a valid ${column.kind}`,
      );
      value = null;
    }
    values[name] = value;
  }
  return values;
}

/**
 * A missing column and an explicit null are the same absence of a value. A
 * json column compares structurally — the value decoded from storage is never
 * the same object as a fresh projection — every other kind by identity.
 */
function sameValue(
  column: ModelDef["columns"][string] | undefined,
  existing: unknown,
  projected: unknown,
): boolean {
  const before = existing ?? null;
  const after = projected ?? null;
  if (column?.kind === "json") return Bun.deepEquals(before, after);
  return Object.is(before, after);
}

// ---------------------------------------------------------------------------
// Reconcile
// ---------------------------------------------------------------------------

type PairDefinition = { model: ModelDef; source: SourceDef };

async function resolvePair(
  appId: string,
  model: string,
  source: string,
): Promise<PairDefinition | null> {
  const app = await getApp(appId);
  if (!app || appDefinitionNeedsRepair(app)) return null;
  const modelDef = app.definition.models[model];
  const sourceDef = modelDef?.sources?.[source];
  return modelDef && sourceDef ? { model: modelDef, source: sourceDef } : null;
}

/**
 * Everything a pass's projection depends on: the full source definition plus
 * the shape of every column bound to it. Snapshotted before the unlocked pull
 * and compared under the lock — ANY drift (script, args, connection, config,
 * join key, bindings) aborts the pass rather than projecting a stale payload
 * through fresh rules. Serialization order is stable because both reads parse
 * the same stored definition; a concurrent definition write that merely
 * reorders keys aborts too, which is the safe direction.
 */
function pairFingerprint(model: ModelDef, sourceName: string, source: SourceDef): string {
  const bindings = Object.entries(model.columns)
    .filter(([, column]) => column.source?.of === sourceName)
    .map(([name, column]) => ({
      name,
      kind: column.kind,
      enum: column.enum ?? null,
      required: column.required === true,
      hidden: column.hidden === true,
      field: column.source?.field,
      transform: column.source?.transform ?? null,
    }));
  return JSON.stringify({ source, bindings });
}

type ReconcileCounts = {
  created: number;
  updated: number;
  refreshed: number;
  unchanged: number;
  markedStale: number;
  staleSweepSkipped?: boolean;
};

type ReconcileTally = Omit<ReconcileCounts, "staleSweepSkipped">;

/** Rows written per transaction. Big enough to amortize COMMIT, small enough
 * that one chunk holds the event loop for milliseconds, not seconds. */
export const RECONCILE_CHUNK_SIZE = 200;

/**
 * Run `write` on each RECONCILE_CHUNK_SIZE slice of `items` in its own transaction, yielding
 * to the event loop between chunks. A chunk's tally lands in `counts` only
 * after it commits, so a failing chunk rolls back its writes and its counts
 * together while earlier chunks stay committed and counted.
 */
/**
 * In-memory state that chunk writes change. A transaction attempt can roll back
 * and run again (decision D6), so each attempt first undoes what the previous
 * attempt of the same chunk changed, and a commit makes the changes final.
 */
interface ChunkState {
  /** Called at the start of each attempt of a chunk transaction. */
  attempt(): void;
  /** Called once the chunk transaction committed. */
  committed(): void;
}

async function writeInChunks<T>(
  appId: string,
  items: readonly T[],
  counts: ReconcileCounts,
  write: (chunk: readonly T[], tally: ReconcileTally, appPresent: boolean) => Promise<void>,
  state?: ChunkState,
): Promise<void> {
  for (let start = 0; start < items.length; start += RECONCILE_CHUNK_SIZE) {
    const chunk = items.slice(start, start + RECONCILE_CHUNK_SIZE);
    const tally = await getStorage().transaction(async () => {
      state?.attempt();
      const chunkTally: ReconcileTally = {
        created: 0,
        updated: 0,
        refreshed: 0,
        unchanged: 0,
        markedStale: 0,
      };
      // One app check per chunk transaction, not one per row write.
      const appPresent = await appExists(appId);
      await write(chunk, chunkTally, appPresent);
      return chunkTally;
    });
    state?.committed();
    counts.created += tally.created;
    counts.updated += tally.updated;
    counts.refreshed += tally.refreshed;
    counts.unchanged += tally.unchanged;
    counts.markedStale += tally.markedStale;
    await yieldToEventLoop();
  }
}

function reconcile(args: {
  appId: string;
  model: string;
  sourceName: string;
  fingerprint: string;
  joinKey: string;
  pull: PullResult;
  warnings: string[];
  /**
   * Mutated chunk-by-chunk so a mid-pass failure still reports the row churn
   * that actually committed: writes run in chunked transactions, and a thrown
   * error must not zero out the chunks that landed before it.
   */
  counts: ReconcileCounts;
}): Promise<void> {
  const { appId, model, sourceName, joinKey, pull, warnings, counts } = args;
  // Lock order: the mutation lock is taken here, and every chunk transaction
  // opens beneath it (see withMutationLock).
  return withMutationLock(appId, model, async () => {
    // Re-read under the lock: the pull ran unlocked, so the definition it was
    // planned against may be gone. Anything that moves the identity or the
    // projection rules of this pair aborts before the first write.
    const fresh = await resolvePair(appId, model, sourceName);
    if (!fresh) {
      throw new SyncPassError(
        `model "${model}" no longer declares source "${sourceName}"; pass aborted with no writes`,
      );
    }
    if (pairFingerprint(fresh.model, sourceName, fresh.source) !== args.fingerprint) {
      throw new SyncPassError(
        `source "${sourceName}" changed while the pull was running; pass aborted with no writes`,
      );
    }
    const modelDef = fresh.model;
    // Hidden columns are rejected by the row-store on every write path, so a
    // hidden binding must not be projected.
    const bindings = Object.entries(modelDef.columns).filter(
      ([, column]) => column.source?.of === sourceName && column.hidden !== true,
    );

    const mine = new Map<string, AppRow>();
    const unkeyed: AppRow[] = [];
    // Reconcile holds the mutation lock, so the unbounded pager is safe. The
    // plain listAppRows cap (100k) would hide rows past it: pulled keys would
    // duplicate and the hidden rows would never be swept stale.
    for (const row of await listAllAppRowsForMigrationUnlocked(appId, model)) {
      if (row.source !== sourceName) continue;
      const key = row[joinKey];
      if (typeof key === "string") mine.set(key, row);
      else unkeyed.push(row);
    }

    const now = new Date().toISOString();
    const actor = `sync:${sourceName}`;
    const seen = new Set<string>();

    // Undo journal for `seen`, `mine` and `warnings` (see ChunkState).
    const undo: (() => void)[] = [];
    let warningsAtChunk = warnings.length;
    const chunkState: ChunkState = {
      attempt() {
        while (undo.length > 0) undo.pop()?.();
        warnings.length = warningsAtChunk;
      },
      committed() {
        undo.length = 0;
        warningsAtChunk = warnings.length;
      },
    };
    const markSeen = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      undo.push(() => seen.delete(key));
    };
    const setMine = (key: string, row: AppRow) => {
      const previous = mine.get(key);
      mine.set(key, row);
      undo.push(() => (previous === undefined ? mine.delete(key) : mine.set(key, previous)));
    };

    await writeInChunks(
      appId,
      pull.records,
      counts,
      async (records, tally, appPresent) => {
        // Patches are collected and written in one batch per chunk; a create
        // still writes at once. Reconcile holds the mutation lock, so each
        // `mine` row is the stored row and the batch needs no re-read.
        let pending: Array<{ key: string; differs: boolean; patch: AppRowPatch }> = [];
        const flush = async () => {
          if (pending.length === 0) return;
          const batch = pending;
          pending = [];
          const results = await patchAppRowsUnlocked(
            appId,
            model,
            modelDef,
            batch.map((entry) => entry.patch),
            appPresent,
          );
          batch.forEach((entry, index) => {
            const updated = results[index];
            if (!updated) {
              warn(warnings, `row "${entry.patch.rowId}" vanished before it could be updated`);
              return;
            }
            setMine(entry.key, updated);
            if (entry.differs) tally.updated += 1;
            else tally.refreshed += 1;
          });
        };
        for (const record of records) {
          if (seen.has(record.key)) {
            warn(warnings, `source returned duplicate key "${record.key}"; the last record wins`);
            // The repeat must start from the earlier record's write.
            if (pending.some((entry) => entry.key === record.key)) await flush();
          }
          markSeen(record.key);
          const values = projectRecord({ record, bindings, joinKey, warnings });
          const envelope = { source: sourceName, syncedAt: now, stale: false };
          const existing = mine.get(record.key);
          if (!existing) {
            // No adoption: a row with no source of its own is not ours to take.
            const created = await createAppRowUnlocked(
              appId,
              model,
              modelDef,
              values,
              { allowSourceManaged: true, envelope, actor },
              appPresent,
            );
            setMine(record.key, created);
            tally.created += 1;
            continue;
          }
          if (!appPresent) {
            // Warn in record order, as a per-row write did.
            warn(warnings, `row "${existing.id}" vanished before it could be updated`);
            continue;
          }
          const differs = Object.entries(values).some(
            ([name, value]) => !sameValue(modelDef.columns[name], existing[name], value),
          );
          pending.push({
            key: record.key,
            differs,
            patch: {
              rowId: existing.id,
              prior: existing,
              values,
              options: {
                allowSourceManaged: true,
                envelope,
                actor,
                // Freshness must be meaningful: syncedAt advances on every confirmed
                // row, updatedAt only when projected data actually moved.
                ...(differs ? {} : { skipUpdatedAt: true }),
              },
            },
          });
        }
        await flush();
      },
      chunkState,
    );

    const unseen = [...mine.entries()]
      .filter(([key]) => !seen.has(key))
      .map(([, row]) => row)
      .concat(unkeyed);
    if (!pull.complete) {
      counts.staleSweepSkipped = true;
      counts.unchanged += unseen.length;
      warn(warnings, "pull reported an incomplete window; stale sweep skipped");
      return;
    }
    await writeInChunks(appId, unseen, counts, async (rows, tally, appPresent) => {
      const patches: AppRowPatch[] = [];
      for (const row of rows) {
        if (row.stale === true) {
          tally.unchanged += 1;
          continue;
        }
        patches.push({
          rowId: row.id,
          prior: row,
          values: {},
          options: {
            allowSourceManaged: true,
            skipUpdatedAt: true,
            // syncedAt records last confirmed presence, so it stays frozen here.
            envelope: {
              source: sourceName,
              syncedAt: typeof row.syncedAt === "string" ? row.syncedAt : now,
              stale: true,
            },
          },
        });
        tally.markedStale += 1;
      }
      await patchAppRowsUnlocked(appId, model, modelDef, patches, appPresent);
    });
  });
}

// ---------------------------------------------------------------------------
// Pass orchestration
// ---------------------------------------------------------------------------

/** In-process single-flight guard, keyed `<appId>:<model>:<source>`. */
const inFlight = new Map<string, Promise<SyncPassResult>>();
const SYNC_PASS_CONCURRENCY = 3;

function passBase(args: {
  model: string;
  source: string;
  connector: SourceDef["connector"];
  invokedBy?: string;
}): SyncPassResult {
  return {
    model: args.model,
    source: args.source,
    connector: args.connector,
    pulled: 0,
    created: 0,
    updated: 0,
    refreshed: 0,
    unchanged: 0,
    markedStale: 0,
    warnings: [],
    durationMs: 0,
    ...(args.invokedBy === undefined ? {} : { invokedBy: args.invokedBy }),
  };
}

async function executePass(args: {
  appId: string;
  model: string;
  sourceName: string;
  source: SourceDef;
  invokedBy?: string;
  buildCredentials?: typeof buildScriptCredentialBindingsWithFailures;
}): Promise<SyncPassResult> {
  const startedMs = Date.now();
  const lastStartedAt = new Date(startedMs).toISOString();
  const warnings: string[] = [];
  const base = passBase({
    model: args.model,
    source: args.sourceName,
    connector: args.source.connector,
    invokedBy: args.invokedBy,
  });

  // Set once the pair resolves. finish() skips the status write when the live
  // definition no longer matches this pass's snapshot: an obsolete pass must
  // not resurrect status a migration just invalidated, nor seed an orphan key
  // for a pair that changed or vanished while it was in flight.
  let plannedFingerprint: string | null = null;

  const finish = (result: SyncPassResult): Promise<SyncPassResult> =>
    withSpan("app.sync.finish", () => finishPass(result));
  const finishPass = async (result: SyncPassResult): Promise<SyncPassResult> => {
    const scrubbed = scrubObject({ ...result, warnings, durationMs: Date.now() - startedMs });
    const current = await resolvePair(args.appId, args.model, args.sourceName);
    const stillCurrent =
      plannedFingerprint !== null &&
      current !== null &&
      pairFingerprint(current.model, args.sourceName, current.source) === plannedFingerprint;
    if (stillCurrent) await writeSyncStatus(args.appId, scrubbed, lastStartedAt);
    return scrubbed;
  };

  // Reconcile mutates this accumulator chunk-by-chunk, so the error path below
  // reports the churn that actually committed instead of the zero-count base.
  const counts: ReconcileCounts = {
    created: 0,
    updated: 0,
    refreshed: 0,
    unchanged: 0,
    markedStale: 0,
  };
  let pulled = 0;

  try {
    // Snapshot the pair's projection rules before the unlocked pull; reconcile
    // compares under the lock and aborts on any drift.
    const planned = await resolvePair(args.appId, args.model, args.sourceName);
    if (!planned) {
      throw new SyncPassError(
        `model "${args.model}" no longer declares source "${args.sourceName}"; pass aborted with no writes`,
      );
    }
    // Pull from the SAME snapshot the fingerprint was computed from:
    // args.source was captured at pair-selection time and may already be
    // stale (an earlier pass's await lets the definition move); pulling it
    // while fingerprinting the fresh resolve would let drifted data commit.
    const source = planned.source;
    const fingerprint = pairFingerprint(planned.model, args.sourceName, source);
    plannedFingerprint = fingerprint;

    // Pull OUTSIDE the lock; reconcile inside it. Pulled values persist into
    // rows any app.use principal can later read, so secrets are redacted here
    // at the persistence boundary — the finish() scrub only covers the pass
    // summary, never pull.records. The sweep scrubber skips rules a clean text
    // cannot trigger: the default one re-reads the env per string and blocks
    // the event loop for tens of ms on a few hundred rows.
    const pulledRaw = await withSpan(
      "app.sync.pull",
      () =>
        source.connector === "script"
          ? pullFromScript({
              appId: args.appId,
              model: args.model,
              sourceName: args.sourceName,
              source,
              ...(args.buildCredentials ? { buildCredentials: args.buildCredentials } : {}),
            })
          : pullFromSwarmTasks(source, args.invokedBy),
      { connector: source.connector },
    );
    const pull = await withSpan("app.sync.scrub", () =>
      scrubObject(pulledRaw, undefined, undefined, createSweepScrubber()),
    );
    pulled = pull.records.length;
    for (const warning of pull.warnings) warn(warnings, warning);
    await withSpan(
      "app.sync.reconcile",
      () =>
        reconcile({
          appId: args.appId,
          model: args.model,
          sourceName: args.sourceName,
          fingerprint,
          joinKey: source.joinKey,
          pull,
          warnings,
          counts,
        }),
      { records: pull.records.length },
    );
    return finish({ ...base, ...counts, pulled });
  } catch (error) {
    const message =
      error instanceof SyncPassError
        ? error.message
        : error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);
    const code = error instanceof SyncPassError ? error.code : undefined;
    return finish({ ...base, ...counts, pulled, error: message, ...(code ? { code } : {}) });
  }
}

async function runPass(args: {
  appId: string;
  model: string;
  sourceName: string;
  source: SourceDef;
  invokedBy?: string;
  buildCredentials?: typeof buildScriptCredentialBindingsWithFailures;
}): Promise<SyncPassResult> {
  const key = `${args.appId}:${args.model}:${args.sourceName}`;
  if (inFlight.has(key)) {
    // A pass for this pair is already running: do not pull again.
    return scrubObject({
      ...passBase({
        model: args.model,
        source: args.sourceName,
        connector: args.source.connector,
        invokedBy: args.invokedBy,
      }),
      warnings: ["a sync pass for this pair is already running; this trigger did not pull"],
      skipped: true as const,
      alreadyRunning: true as const,
    });
  }
  const pass = executePass(args);
  inFlight.set(key, pass);
  try {
    return await pass;
  } finally {
    if (inFlight.get(key) === pass) inFlight.delete(key);
  }
}

function noPairIssue(input: { model?: string; source?: string }): AppValidationIssue {
  if (input.source !== undefined) {
    return {
      path: "source",
      message:
        input.model !== undefined
          ? `unknown source "${input.source}" on model "${input.model}"`
          : `unknown source "${input.source}" — no model declares it`,
    };
  }
  if (input.model !== undefined) {
    return { path: "model", message: `model "${input.model}" declares no sources` };
  }
  return { path: "appId", message: "no model declares a source to sync" };
}

/**
 * One credential build per run-as agent for the passes of one sync call. Every
 * pass of an app resolves the same bindings, and the build costs about ten
 * statements (config, bindings, OAuth authorizations), so a 9-pass call paid
 * ninety for what one build returns. Concurrent passes share the in-flight
 * promise; a failed build is dropped so the next pass retries.
 * shortcut: the memo lives for one runAppSync call, so a binding changed
 * mid-call reaches the next call, not the passes already started.
 */
function sharedCredentialBuilder(): typeof buildScriptCredentialBindingsWithFailures {
  const builds = new Map<string, ReturnType<typeof buildScriptCredentialBindingsWithFailures>>();
  return (input) => {
    const key = `${input.agentId ?? ""}|${input.repoId ?? ""}`;
    let build = builds.get(key);
    if (!build) {
      build = buildScriptCredentialBindingsWithFailures(input);
      build.catch(() => builds.delete(key));
      builds.set(key, build);
    }
    return build;
  };
}

/**
 * Run every `(model x source)` pair the input selects, up to
 * `SYNC_PASS_CONCURRENCY` at a time. Each pass
 * pulls outside the per-(app, model) mutation lock and reconciles inside it.
 */
/** The (model, source) pairs a sync call selects. */
function selectedPairs(
  models: AppDefinition["models"],
  input: { model?: string; source?: string },
): Array<{ model: string; sourceName: string; source: SourceDef }> {
  return (input.model !== undefined ? [input.model] : Object.keys(models)).flatMap((model) =>
    Object.entries(models[model]?.sources ?? {})
      .filter(([sourceName]) => input.source === undefined || sourceName === input.source)
      .map(([sourceName, source]) => ({ model, sourceName, source })),
  );
}

/**
 * The refusal of a sync call whose selection is one pair, on a principal-mode package script
 * that cannot run as its extension (`appScriptBinding`): `code` and the issue. The doors (the
 * HTTP route, the sync action and `app-sync`, which scheduled syncs call) answer it before
 * `runAppSync`. A selection of more pairs runs: the other pairs sync, and the pass of such a
 * source fails in `pullFromScript`, before any run identity, with an error that starts with the
 * code. Null otherwise.
 */
export async function packageScriptSyncRefusal(
  app: AppRecord,
  input: { model?: string; source?: string },
): Promise<(AppSyncResult & { issues: AppValidationIssue[] }) | null> {
  if (appDefinitionNeedsRepair(app)) return null;
  const pairs = selectedPairs(app.definition.models, input);
  if (pairs.length !== 1) return null;
  const issues: AppValidationIssue[] = [];
  for (const { model, sourceName, source } of pairs) {
    if (source.connector !== "script") continue;
    const script = await getScriptById(source.scriptId);
    const { appScriptBinding } = await import("../extensions/managed-run");
    const decision = script ? await appScriptBinding(app.id, script, "sync source") : null;
    if (decision && "refusal" in decision) {
      issues.push({ path: `models.${model}.sources.${sourceName}`, message: decision.refusal });
    }
  }
  return issues.length > 0
    ? { ok: false, passes: [], issues, code: EXTENSION_SCRIPT_NOT_RUNNABLE }
    : null;
}

export async function runAppSync(input: {
  appId: string;
  model?: string;
  source?: string;
  invokedBy?: string;
}): Promise<AppSyncResult> {
  const app = await getApp(input.appId);
  if (!app) {
    return {
      ok: false,
      passes: [],
      issues: [{ path: "appId", message: `app "${input.appId}" not found` }],
    };
  }
  if (appDefinitionNeedsRepair(app)) {
    return {
      ok: false,
      passes: [],
      issues: [{ path: "definition", message: "app definition needs repair before it can sync" }],
    };
  }
  const models = app.definition.models;
  if (input.model !== undefined && !Object.hasOwn(models, input.model)) {
    return {
      ok: false,
      passes: [],
      issues: [{ path: "model", message: `unknown model "${input.model}"` }],
    };
  }

  const pairs = selectedPairs(models, input);
  if (pairs.length === 0) {
    return { ok: false, passes: [], issues: [noPairIssue(input)] };
  }

  // Passes pull outside the per-(app, model) lock and reconcile inside it, so
  // they overlap safely; results stay in `pairs` order.
  // shortcut: fixed limit of 3 script subprocesses per sync call, make it
  // configurable if one app's passes need more or fewer.
  const passes: SyncPassResult[] = new Array(pairs.length);
  const buildCredentials = sharedCredentialBuilder();
  let next = 0;
  const worker = async () => {
    while (next < pairs.length) {
      const i = next++;
      passes[i] = await runPass({
        appId: app.id,
        ...(pairs[i] as (typeof pairs)[number]),
        invokedBy: input.invokedBy,
        buildCredentials,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_PASS_CONCURRENCY, pairs.length) }, worker));
  return { ok: passes.every((pass) => pass.error === undefined), passes };
}
