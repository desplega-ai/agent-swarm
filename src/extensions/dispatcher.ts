import { claimsExtensionActor } from "@desplega/extensions/runtime-operations";
import { isTaskContentEvent } from "@desplega/extensions/task-content";
import { isInTransaction } from "../be/db-client";
import { setAssetsEnabled } from "../be/extensions/assets";
import { insertExtensionRun, recordExtensionFailure, setExtensionState } from "../be/extensions/db";
import { withSpan } from "../otel";
import { grantLeadEquivalence, revokeLeadEquivalence } from "../rbac/elevated-agents";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { SwarmEventMap, ToolSource } from "./contract";
import { buildCtx } from "./ctx";
import type { ExtensionHandler, LoadedExtension } from "./loader";
import {
  type ExtensionRunCredential,
  extensionRunCredential,
  isPrincipalMode,
  principalAssetOwner,
  revokeExtensionCredentials,
} from "./principal";
import { requestRuntimeRepair } from "./repair-task";
import { extensionHasTaskContentGrant, reduceTaskEventPayload } from "./task-content";

type PreEventName = Extract<keyof SwarmEventMap, `pre.${string}`>;
type PostEventName = Extract<keyof SwarmEventMap, `post.${string}`>;
type DispatchOptions = { skipExtensionId?: string };
type PreDispatchOptions<E extends PreEventName> = DispatchOptions & {
  /** Per-handler time limit for a hot path; never above `EXTENSION_HANDLER_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Hand each handler a deep copy, so an in-place edit reaches neither the next handler nor the boundary. */
  isolatePayload?: boolean;
  /** Boundary-specific reshaping of a modify result (runs before validateModify). */
  transformModify?: (args: {
    data: Record<string, unknown>;
    currentPayload: Record<string, unknown>;
    extension: { id: string; name: string; version: number };
  }) => Record<string, unknown>;
  /** Boundary-specific schema check of a modify result; a failure is attributed to the extension. */
  validateModify?: (
    data: SwarmEventMap[E]["modify"],
  ) =>
    | { success: true; data: SwarmEventMap[E]["modify"] }
    | { success: false; error: unknown }
    | Promise<
        { success: true; data: SwarmEventMap[E]["modify"] } | { success: false; error: unknown }
      >;
};

export type PreDispatchResult<E extends PreEventName> =
  | { action: "continue" }
  | { action: "modify"; data: SwarmEventMap[E]["modify"] }
  | {
      action: "block";
      reason: string;
      extension: { id: string; name: string };
    };

const registry = new Map<string, LoadedExtension>();
/**
 * The credential of each registered principal-mode installation: minted on its first
 * `ctx.swarm` call, released when it unregisters (disable, version change, auto-disable,
 * uninstall). Not per run: a hook may finish work it started after it returned.
 */
const runCredentials = new Map<string, ExtensionRunCredential>();
const extensionAgentIds = new Set<string>();
const extensionByAgent = new Map<string, string>();

export class ExtensionAbortedError extends Error {
  constructor() {
    super("Extension handler is aborted or unregistered");
    this.name = "ExtensionAbortedError";
  }
}

export function isRegistered(id: string): boolean {
  return registry.has(id);
}

export function isExtensionAgentId(agentId: string | null | undefined): boolean {
  return !!agentId && extensionAgentIds.has(agentId);
}

/**
 * Whether an extension makes this tool call. A script that a legacy extension runs calls as the
 * extension's `ext:` agent with origin `script-sdk`, so the origin alone does not tell.
 */
export function isExtensionCaller(info: { callOrigin: string; agentId?: string }): boolean {
  return info.callOrigin === "extension" || isExtensionAgentId(info.agentId);
}

/**
 * Per-process secret that authenticates extension-originated loopback calls. Only the
 * in-process `ctx.swarm` SDK holds it; the bridge grants `callOrigin: "extension"` solely
 * when the request presents it, so an agent header alone can never claim that origin.
 */
const extensionBridgeToken = crypto.randomUUID();

export function getExtensionBridgeToken(): string {
  return extensionBridgeToken;
}

/** Resolve the bridge call origin from the agent identity plus the per-process token. */
export function resolveBridgeCallOrigin(
  agentId: string | undefined,
  token: string | undefined,
): "extension" | "script-sdk" {
  return isExtensionAgentId(agentId) && token === extensionBridgeToken ? "extension" : "script-sdk";
}

export function extensionIdForAgent(agentId: string | null | undefined): string | undefined {
  return agentId && isExtensionAgentId(agentId) ? extensionByAgent.get(agentId) : undefined;
}

/**
 * The extension that created a task, from its stored `creatorAgentId`: a legacy `ext:` agent or an
 * `extensionActorId`, which only the principal path stores. Never pass a caller-supplied value.
 */
export function extensionIdForCreator(
  creatorAgentId: string | null | undefined,
): string | undefined {
  return creatorAgentId?.match(/^extension:(.+)@\d+$/)?.[1] ?? extensionIdForAgent(creatorAgentId);
}

/**
 * The creator that a retry, resume or follow-up of a task keeps: its stored `extensionActorId`.
 * The copy then stays the extension's task for the memory gate, the self-skip above and the
 * grant scope. Any other creator gives `undefined`: each path keeps its own rule for it.
 */
export function extensionCreatorOf(creatorAgentId: string | null | undefined): string | undefined {
  return creatorAgentId && claimsExtensionActor(creatorAgentId) ? creatorAgentId : undefined;
}

/**
 * The extension that owns a schedule, so it does not hear its own fire: the legacy `ext:`
 * agent that created it, else the principal-mode extension whose package manages it.
 */
export async function scheduleOwnerExtensionId(schedule: {
  id: string;
  createdByAgentId?: string | null;
}): Promise<string | undefined> {
  return (
    extensionIdForAgent(schedule.createdByAgentId) ??
    (await principalAssetOwner("schedule", schedule.id))?.extensionId
  );
}

class ExtensionTimeoutError extends Error {
  constructor() {
    super("Extension handler timed out");
    this.name = "ExtensionTimeoutError";
  }
}

/** One operation the swarm denied to a running handler. Holds no arguments and no values. */
export type ExtensionDenial = { operation: string };
export type ExtensionDenialRecorder = (denial: ExtensionDenial) => void;

const MAX_RECORDED_DENIALS = 8;

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** The tool source of a tool event, or undefined for every other event. */
function toolSourceOf(event: keyof SwarmEventMap, payload: unknown): ToolSource | undefined {
  if (event !== "pre.tool.call" && event !== "post.tool.call") return undefined;
  return stringField(payload, "requestInfo", "callOrigin") === "native" ? "native" : "mcp";
}

function handlersFor(event: keyof SwarmEventMap, payload: unknown, opts?: DispatchOptions) {
  const toolSource = toolSourceOf(event, payload);
  return [...registry.values()]
    .filter((loaded) => loaded.record.id !== opts?.skipExtensionId)
    .filter(
      (loaded) => !toolSource || (loaded.manifest.toolSources ?? ["mcp"]).includes(toolSource),
    )
    .flatMap((loaded) =>
      loaded.handlers
        .filter((handler) => handler.event === event)
        .map((handler) => ({ loaded, handler })),
    )
    .sort(
      (a, b) =>
        a.handler.priority - b.handler.priority ||
        a.loaded.record.name.localeCompare(b.loaded.record.name),
    );
}

type RunContext = { agentId: string | null; subject: string | null };

function snippet(text: unknown, max = 80): string {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Who and what a run row refers to, so the run log can say which agent was
 * blocked and on what. Never stores the full payload: subjects are short and
 * secret-scrubbed.
 */
function field(source: unknown, ...path: string[]): unknown {
  let current: unknown = source;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function stringField(source: unknown, ...path: string[]): string | null {
  const value = field(source, ...path);
  return typeof value === "string" ? value : null;
}

export function runContext(event: keyof SwarmEventMap, payload: unknown): RunContext {
  const requestAgent = stringField(payload, "requestInfo", "agentId");
  let agentId: string | null = null;
  let subject: string | null = null;
  switch (event) {
    case "pre.tool.call":
    case "post.tool.call":
      agentId = requestAgent;
      subject = `tool ${stringField(payload, "tool") ?? "?"}`;
      break;
    case "pre.task.create":
      agentId = requestAgent ?? stringField(payload, "options", "agentId");
      subject = `${stringField(payload, "origin") ?? "?"}: ${snippet(field(payload, "description"))}`;
      break;
    case "post.task.blocked":
      agentId = stringField(payload, "requester", "agentId");
      subject = `${stringField(payload, "origin") ?? "?"}: ${stringField(payload, "extension", "name") ?? "?"}`;
      break;
    case "pre.task.followUp":
      agentId = stringField(payload, "workerAgentId");
      subject =
        `task ${stringField(payload, "completedTask", "id") ?? "?"} ${stringField(payload, "status") ?? ""}`.trim();
      break;
    case "pre.task.steer":
      agentId = stringField(payload, "sender", "agentId");
      subject = `${stringField(payload, "source") ?? "?"}: task ${stringField(payload, "task", "id") ?? "?"}`;
      break;
    case "pre.slack.route":
    case "post.slack.message":
      subject = `channel ${stringField(payload, "channelId") ?? "?"}: ${snippet(field(payload, "text"), 60)}`;
      break;
    case "post.approval.resolved":
      subject = `approval ${stringField(payload, "requestId") ?? "?"}: ${stringField(payload, "status") ?? "?"}`;
      break;
    case "post.task.budgetRefused":
      agentId = stringField(payload, "agentId");
      subject = `task ${stringField(payload, "task", "id") ?? "?"}: ${stringField(payload, "cause") ?? "?"} budget`;
      break;
    // Ids only: an email subject or a WhatsApp text is personal content.
    case "post.email.received":
      subject = `inbox ${stringField(payload, "inboxId") ?? "?"}: thread ${stringField(payload, "threadId") ?? "?"}`;
      break;
    case "post.kapso.message":
      subject = `number ${stringField(payload, "phoneNumberId") ?? "?"}: message ${stringField(payload, "messageId") ?? "?"}`;
      break;
    // Ids only: a chat message text is personal content.
    case "pre.chat.route":
    case "post.chat.message": {
      const taskId = stringField(payload, "taskId");
      subject = `${stringField(payload, "adapter") ?? "?"} thread ${stringField(payload, "threadId") ?? "?"}${taskId ? `: task ${taskId}` : ""}`;
      break;
    }
    case "post.vcs.event": {
      const number = field(payload, "number");
      subject = `${stringField(payload, "provider") ?? "?"} ${stringField(payload, "kind") ?? "?"}.${stringField(payload, "action") ?? "?"}: ${stringField(payload, "repo") ?? "?"}${typeof number === "number" ? `#${number}` : ""}`;
      break;
    }
    // Ids only: a comment is personal content.
    case "post.jira.issue":
      subject = `jira ${stringField(payload, "action") ?? "?"}: ${stringField(payload, "issueKey") ?? "?"}`;
      break;
    case "pre.credential.select": {
      agentId = stringField(payload, "agentId");
      const taskId = stringField(payload, "taskId");
      subject = `keys ${stringField(payload, "keyType") ?? "?"}${taskId ? `: task ${taskId}` : ""}`;
      break;
    }
    // An agent-scoped memory is private: its id only, never its key.
    case "pre.memory.write": {
      agentId = stringField(payload, "writer", "agentId");
      const scope = stringField(payload, "target", "scope") ?? "?";
      const target =
        stringField(payload, "target", "id") ??
        (scope === "swarm" ? stringField(payload, "target", "key") : null) ??
        "new";
      subject = `memory ${stringField(payload, "operation") ?? "?"} ${scope}: ${target}`;
      break;
    }
    case "pre.schedule.fire":
    case "post.schedule.fired": {
      agentId = stringField(payload, "schedule", "createdByAgentId");
      const outcome = stringField(payload, "outcome");
      subject = `schedule ${stringField(payload, "schedule", "name") ?? "?"}: ${stringField(payload, "trigger") ?? "?"}${outcome ? ` ${outcome}` : ""}`;
      break;
    }
    case "pre.heartbeat.remediate":
      agentId = stringField(payload, "task", "agentId");
      subject = `task ${stringField(payload, "task", "id") ?? "?"} ${stringField(payload, "classification") ?? ""} -> ${stringField(payload, "proposedAction") ?? ""}`;
      break;
    default: {
      agentId = stringField(payload, "task", "agentId");
      const taskId = stringField(payload, "task", "id");
      subject = taskId ? `task ${taskId}: ${snippet(field(payload, "task", "task"))}` : null;
    }
  }
  return { agentId, subject: subject ? scrubSecrets(subject) : null };
}

async function writeRun(
  loaded: LoadedExtension,
  event: keyof SwarmEventMap,
  action: "continue" | "modify" | "block" | "error" | "timeout",
  durationMs: number,
  message?: string,
  context?: RunContext,
): Promise<void> {
  try {
    await insertExtensionRun({
      extensionId: loaded.record.id,
      version: loaded.record.activeVersion,
      event,
      action,
      durationMs,
      message: message ?? null,
      agentId: context?.agentId ?? null,
      subject: context?.subject ?? null,
    });
  } catch (error) {
    console.error(
      "[extensions] Failed to store handler run:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}

function deniedNames(operations: ReadonlySet<string>): string {
  const names = [...operations].map((op) => JSON.stringify(op)).join(", ");
  return `${operations.size === 1 ? "operation" : "operations"} ${names}`;
}

/**
 * A run of a principal-mode extension that the swarm denied an operation. It fails like a thrown
 * error: its result is ignored and it counts toward auto-disable.
 */
class ExtensionDeniedError extends Error {
  constructor(extensionId: string, operations: ReadonlySet<string>) {
    super(
      `The swarm denied the extension ${deniedNames(operations)}. The run failed and counts toward auto-disable. An admin grants a supported operation with PUT /api/extensions/${extensionId}/runtime-grants.`,
    );
    this.name = "ExtensionDeniedError";
  }
}

/**
 * Whether a denial fails the run. A legacy installation (its `ext:` agent) only records it, as
 * before step 6a. A principal-mode one fails the run, except a `pre` handler that still blocks
 * or modifies: a gate that refuses or redacts after a denial keeps its result and counts no
 * failure, so it can never auto-disable itself into letting everything pass.
 */
function denialFailsRun(loaded: LoadedExtension, event: string, result: unknown): boolean {
  return isPrincipalMode(loaded) && !isKeptPreResult(event, result);
}

function isBlockResult(event: string, result: unknown): boolean {
  return (
    event.startsWith("pre.") &&
    typeof result === "object" &&
    result !== null &&
    "action" in result &&
    result.action === "block" &&
    "reason" in result &&
    typeof result.reason === "string"
  );
}

/** A `pre` result that a denial never discards: a block, or a modify (a redaction). */
function isKeptPreResult(event: string, result: unknown): boolean {
  return (
    isBlockResult(event, result) ||
    (event.startsWith("pre.") && (result as { action?: unknown } | null)?.action === "modify")
  );
}

/**
 * One `error` row that names the operations the swarm denied during a handler run, also when
 * the hook caught the denial or ignored the failed result. Record only: the run keeps its own
 * outcome and row, and the failure count does not change. Used for a legacy installation, for a
 * block or a modify that a principal-mode gate keeps, and next to a handler's own thrown error.
 */
async function recordDenials(
  loaded: LoadedExtension,
  event: keyof SwarmEventMap,
  operations: ReadonlySet<string>,
  durationMs: number,
  payload: unknown,
): Promise<void> {
  if (operations.size === 0) return;
  await writeRun(
    loaded,
    event,
    "error",
    durationMs,
    `The swarm denied the extension ${deniedNames(operations)}. This entry records the denial only: the run keeps its result and no failure is counted.`,
    runContext(event, payload),
  );
}

async function markSuccess(loaded: LoadedExtension): Promise<void> {
  if (loaded.record.consecutiveFailures === 0 && loaded.record.lastError === null) return;
  try {
    const next = await setExtensionState(loaded.record.id, {
      consecutiveFailures: 0,
      lastError: null,
    });
    // Only a row of the version it runs as: `markFailure` counts against that version.
    if (next?.activeVersion === loaded.record.activeVersion) loaded.record = next;
  } catch (error) {
    console.error(
      "[extensions] Failed to reset failure count:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}

/**
 * Record a failed run. `counted: false` writes the run row only: the failure count and the
 * auto-disable stay as they are. The count applies only while the version that the handler ran
 * as (`loaded.record.activeVersion`, which only a row of that version replaces) is still active.
 * A stale version's failure keeps its run row, counts nothing and leaves `loaded.record` as it is.
 */
async function markFailure(
  loaded: LoadedExtension,
  event: keyof SwarmEventMap,
  error: unknown,
  durationMs: number,
  payload?: unknown,
  counted = true,
): Promise<void> {
  const timedOut = error instanceof ExtensionTimeoutError;
  const message = scrubSecrets(error instanceof Error ? error.message : String(error));
  await writeRun(
    loaded,
    event,
    timedOut ? "timeout" : "error",
    durationMs,
    counted
      ? message
      : `${message} This failure counts toward no auto-disable: the handler of a gate was denied an operation, and disabling the gate would let every event pass.`,
    runContext(event, payload),
  );
  if (!counted) return;
  try {
    const next = await recordExtensionFailure(
      loaded.record.id,
      loaded.record.activeVersion,
      message,
      positiveEnv("EXTENSION_MAX_CONSECUTIVE_FAILURES", 5),
    );
    if (!next) return;
    loaded.record = next;
    if (next.status === "auto-disabled") {
      unregister(next.id);
      requestRuntimeRepair({
        extension: next,
        reason: "auto-disabled",
        event,
        isGate: loaded.handlers.some((handler) => handler.event.startsWith("pre.")),
      });
      // Its scheduled and workflow script runs stop acting too, as on a disable.
      await revokeExtensionCredentials(next.id);
      await loaded.dispose();
      // Same rule as an explicit disable: its assets pause, and enable restores them.
      await setAssetsEnabled(next.id, false);
    }
  } catch (persistError) {
    console.error(
      "[extensions] Failed to update failure count:",
      scrubSecrets(persistError instanceof Error ? persistError.message : String(persistError)),
    );
  }
}

async function runHandler(
  loaded: LoadedExtension,
  handler: ExtensionHandler,
  event: keyof SwarmEventMap,
  payload: unknown,
  timeoutMs?: number,
): Promise<{ ok: true; result: unknown; durationMs: number } | { ok: false }> {
  const controller = new AbortController();
  const startedAt = Date.now();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  // Denials of this run only, recorded after it settles. A late call records nothing.
  const denials = new Set<string>();
  let recording = true;
  const recordDenial: ExtensionDenialRecorder = ({ operation }) => {
    if (recording && denials.size < MAX_RECORDED_DENIALS) denials.add(operation);
  };
  const run = runCredentials.get(loaded.record.id);
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => {
          controller.abort();
          reject(new ExtensionTimeoutError());
        },
        Math.min(positiveEnv("EXTENSION_HANDLER_TIMEOUT_MS", 5_000), timeoutMs ?? Infinity),
      );
      timeout.unref?.();
    });
    const result = await withSpan(
      `extension ${event}`,
      async (span) => {
        try {
          const result = await Promise.race([
            Promise.resolve().then(() =>
              handler.handler(
                payload as never,
                buildCtx(loaded, event, controller.signal, recordDenial, run),
              ),
            ),
            timeoutPromise,
          ]);
          if (denials.size > 0 && denialFailsRun(loaded, event, result)) {
            throw new ExtensionDeniedError(loaded.record.id, denials);
          }
          span.setAttribute("extension.outcome", isBlockResult(event, result) ? "blocked" : "ok");
          return result;
        } catch (error) {
          span.setAttribute(
            "extension.outcome",
            error instanceof ExtensionTimeoutError ? "timeout" : "error",
          );
          throw error;
        } finally {
          // Operation names only, so traces can count denials.
          if (denials.size > 0) span.setAttribute("extension.denials", [...denials].join(","));
        }
      },
      {
        "extension.id": loaded.record.id,
        "extension.name": loaded.record.name,
        "extension.event": event,
      },
    );
    recording = false;
    const durationMs = Date.now() - startedAt;
    await recordDenials(loaded, event, denials, durationMs, payload);
    return { ok: true, result, durationMs };
  } catch (error) {
    recording = false;
    // A denial that failed the run is named in its failure row: no record-only row.
    if (!(error instanceof ExtensionDeniedError)) {
      await recordDenials(loaded, event, denials, Date.now() - startedAt, payload);
    }
    // The registration ended or went stale while the handler ran (a disable, or another version
    // became active). That is a cancellation, not a failure of this code: it counts nothing. The
    // version check in `markFailure` does not cover a disable, where the version stays the same,
    // so a count would move a disabled extension to auto-disabled. A timeout counts.
    if (error instanceof ExtensionAbortedError) {
      await writeRun(
        loaded,
        event,
        "error",
        Date.now() - startedAt,
        "The handler stopped: its installation was disabled or another version became active while it ran. No failure is counted.",
        runContext(event, payload),
      );
      return { ok: false };
    }
    // A `pre` handler of a principal-mode extension that failed after a denial is a gate that
    // could not check. Its failure must not auto-disable it: then every event would pass. A
    // timeout still counts: a gate that hangs lets each event pass after the full timeout.
    const counted = !(
      isPrincipalMode(loaded) &&
      event.startsWith("pre.") &&
      denials.size > 0 &&
      !(error instanceof ExtensionDeniedError) &&
      !(error instanceof ExtensionTimeoutError)
    );
    await markFailure(loaded, event, error, Date.now() - startedAt, payload, counted);
    return { ok: false };
  } finally {
    if (timeout) clearTimeout(timeout);
    // A legacy installation's denial stays a record only.
    if (denials.size > 0 && isPrincipalMode(loaded)) {
      requestRuntimeRepair({
        extension: loaded.record,
        reason: "denied",
        event,
        isGate: event.startsWith("pre."),
        deniedOperations: denials,
      });
    }
  }
}

function definedObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Extension modify result data must be an object");
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, child]) => child !== undefined),
  );
}

function mergePayload(
  event: PreEventName,
  payload: Record<string, unknown>,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (event === "pre.task.create") {
    const { description, ...optionChanges } = data;
    return {
      ...payload,
      ...(description === undefined ? {} : { description }),
      options: {
        ...((payload.options as Record<string, unknown> | undefined) ?? {}),
        ...optionChanges,
      },
    };
  }
  if (event === "pre.task.followUp" && data.description !== undefined) {
    const { description, ...changes } = data;
    return { ...payload, ...changes, summary: description };
  }
  return { ...payload, ...data };
}

export function registerLoaded(loaded: LoadedExtension): void {
  unregister(loaded.record.id);
  registry.set(loaded.record.id, loaded);
  // Only a legacy installation acts through its `ext:` agent, with Lead equivalence while it is
  // registered (until step 6b converts it). A principal-mode one acts as itself, with the
  // runtime grants of its active version (src/extensions/principal.ts): its agent link, if a
  // legacy past left one, grants nothing.
  if (isPrincipalMode(loaded)) {
    runCredentials.set(loaded.record.id, extensionRunCredential(loaded.record));
  }
  if (loaded.record.identityMode === "legacy" && loaded.record.agentId) {
    extensionAgentIds.add(loaded.record.agentId);
    extensionByAgent.set(loaded.record.agentId, loaded.record.id);
    grantLeadEquivalence(loaded.record.agentId);
  }
}

export function unregister(extensionId: string): LoadedExtension | undefined {
  const loaded = registry.get(extensionId);
  registry.delete(extensionId);
  runCredentials.get(extensionId)?.release();
  runCredentials.delete(extensionId);
  if (loaded?.record.agentId) {
    extensionAgentIds.delete(loaded.record.agentId);
    extensionByAgent.delete(loaded.record.agentId);
    revokeLeadEquivalence(loaded.record.agentId);
  }
  return loaded;
}

/** True when an enabled extension takes native tool calls: workers skip the hook round trip otherwise. */
export function hasNativeToolHandlers(): boolean {
  return [...registry.values()].some(
    (loaded) =>
      (loaded.manifest.toolSources ?? ["mcp"]).includes("native") &&
      loaded.handlers.some((h) => h.event === "pre.tool.call" || h.event === "post.tool.call"),
  );
}

/** True when an enabled extension handles `event`: lets a boundary skip building a costly payload. */
export function hasHandlers(event: keyof SwarmEventMap): boolean {
  return [...registry.values()].some((loaded) => loaded.handlers.some((h) => h.event === event));
}

export function listRegistered(): LoadedExtension[] {
  return [...registry.values()];
}

export async function dispatchPre<E extends PreEventName>(
  event: E,
  payload: SwarmEventMap[E]["event"],
  opts?: PreDispatchOptions<E>,
): Promise<PreDispatchResult<E>> {
  if (isInTransaction()) {
    console.error("[extensions] pre dispatch inside transaction:", scrubSecrets(String(event)));
    return { action: "continue" };
  }

  const handlers = handlersFor(event, payload, opts);
  // No span without handlers: pre dispatch runs on every tool call and task create.
  if (handlers.length === 0) return { action: "continue" };
  return withSpan(
    `extension.dispatch ${event}`,
    async (span) => {
      const result = await runPreChain(event, payload, handlers, opts);
      span.setAttribute(
        "extension.outcome",
        result.action === "block" ? "blocked" : result.action === "modify" ? "modified" : "ok",
      );
      if (result.action === "block") span.setAttribute("extension.blocked_by", result.extension.id);
      return result;
    },
    { "extension.event": event, "extension.handlers": handlers.length },
  );
}

async function runPreChain<E extends PreEventName>(
  event: E,
  payload: SwarmEventMap[E]["event"],
  handlers: ReturnType<typeof handlersFor>,
  opts?: PreDispatchOptions<E>,
): Promise<PreDispatchResult<E>> {
  let currentPayload: Record<string, unknown> = { ...payload };
  const mergedData: Record<string, unknown> = {};
  let modified = false;
  const needsContentCheck = isTaskContentEvent(event);
  for (const { loaded, handler } of handlers) {
    if (!isRegistered(loaded.record.id)) continue;
    const effectivePayload =
      needsContentCheck &&
      !(await extensionHasTaskContentGrant(loaded, runCredentials.get(loaded.record.id)))
        ? reduceTaskEventPayload(event, currentPayload)
        : currentPayload;
    const run = await runHandler(
      loaded,
      handler,
      event,
      opts?.isolatePayload ? structuredClone(effectivePayload) : effectivePayload,
      opts?.timeoutMs,
    );
    if (!run.ok) continue;
    const result = run.result;
    if (
      result === undefined ||
      (typeof result === "object" &&
        result !== null &&
        (result as { action?: unknown }).action === "continue")
    ) {
      await markSuccess(loaded);
      await writeRun(
        loaded,
        event,
        "continue",
        run.durationMs,
        undefined,
        runContext(event, effectivePayload),
      );
      continue;
    }
    if (typeof result !== "object" || result === null) {
      await markFailure(
        loaded,
        event,
        new Error("Extension pre handler returned an invalid result"),
        run.durationMs,
      );
      continue;
    }
    const preResult = result as { action?: unknown; data?: unknown; reason?: unknown };
    if (preResult.action === "block" && typeof preResult.reason === "string") {
      const reason = scrubSecrets(preResult.reason);
      await markSuccess(loaded);
      await writeRun(
        loaded,
        event,
        "block",
        run.durationMs,
        reason,
        runContext(event, effectivePayload),
      );
      return {
        action: "block",
        reason,
        extension: { id: loaded.record.id, name: loaded.record.name },
      };
    }
    if (preResult.action === "modify") {
      try {
        let data = definedObject(preResult.data);
        if (opts?.transformModify) {
          data = opts.transformModify({
            data,
            currentPayload,
            extension: {
              id: loaded.record.id,
              name: loaded.record.name,
              version: loaded.record.activeVersion,
            },
          });
        }
        if (opts?.validateModify) {
          const validation = await opts.validateModify(data as SwarmEventMap[E]["modify"]);
          if (!validation.success) throw validation.error;
          data = definedObject(validation.data);
        }
        Object.assign(mergedData, data);
        currentPayload = mergePayload(event, currentPayload, data);
        modified = true;
        await markSuccess(loaded);
        await writeRun(
          loaded,
          event,
          "modify",
          run.durationMs,
          undefined,
          runContext(event, effectivePayload),
        );
      } catch (error) {
        await markFailure(loaded, event, error, run.durationMs, effectivePayload);
      }
      continue;
    }
    await markFailure(
      loaded,
      event,
      new Error("Extension pre handler returned an invalid result"),
      run.durationMs,
      effectivePayload,
    );
  }

  return modified
    ? { action: "modify", data: mergedData as SwarmEventMap[E]["modify"] }
    : { action: "continue" };
}

// Bus events emit afterCommit, so post handlers observe committed state only.
// Post dispatch therefore needs no isInTransaction guard.
export async function dispatchPost<E extends PostEventName>(
  event: E,
  payload: SwarmEventMap[E]["event"],
  opts?: DispatchOptions,
): Promise<void> {
  const handlers = handlersFor(event, payload, opts);
  if (handlers.length === 0) return;
  const needsContentCheck = isTaskContentEvent(event);
  await withSpan(
    `extension.dispatch ${event}`,
    async (span) => {
      let failed = 0;
      for (const { loaded, handler } of handlers) {
        if (!isRegistered(loaded.record.id)) continue;
        const effectivePayload =
          needsContentCheck &&
          !(await extensionHasTaskContentGrant(loaded, runCredentials.get(loaded.record.id)))
            ? reduceTaskEventPayload(event, payload)
            : payload;
        const run = await runHandler(loaded, handler, event, effectivePayload);
        if (run.ok) {
          await markSuccess(loaded);
          await writeRun(
            loaded,
            event,
            "continue",
            run.durationMs,
            undefined,
            runContext(event, effectivePayload),
          );
        } else {
          failed += 1;
        }
      }
      span.setAttribute("extension.failed_handlers", failed);
    },
    { "extension.event": event, "extension.handlers": handlers.length },
  );
}
