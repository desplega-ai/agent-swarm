import { isInTransaction } from "../be/db-client";
import { setAssetsEnabled } from "../be/extensions/assets";
import { insertExtensionRun, recordExtensionFailure, setExtensionState } from "../be/extensions/db";
import { withSpan } from "../otel";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { SwarmEventMap, ToolSource } from "./contract";
import { buildCtx } from "./ctx";
import { revokeExtensionCredentials } from "./identity";
import type { ExtensionHandler, LoadedExtension } from "./loader";

type PreEventName = Extract<keyof SwarmEventMap, `pre.${string}`>;
type PostEventName = Extract<keyof SwarmEventMap, `post.${string}`>;
type DispatchOptions = {
  skipExtensionId?: string;
  /**
   * The verified agent behind a request whose payload has no `requestInfo`, such as a REST call.
   * Only the run log reads it. Hooks never see it.
   */
  initiatorAgentId?: string;
};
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
const activeInvocations = new Map<LoadedExtension, Set<AbortController>>();

export class ExtensionAbortedError extends Error {
  constructor() {
    super("Extension handler is aborted or unregistered");
    this.name = "ExtensionAbortedError";
  }
}

export function isRegistered(id: string): boolean {
  return registry.has(id);
}

class ExtensionTimeoutError extends Error {
  constructor() {
    super("Extension handler timed out");
    this.name = "ExtensionTimeoutError";
  }
}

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

/** An agent ID, or null when absent or empty (extension calls send an empty `x-agent-id`). */
function agentField(source: unknown, ...path: string[]): string | null {
  return stringField(source, ...path) || null;
}

// Terminal status kinds where the assignee's own session or runner chose the outcome.
// See TASK_STATUS_KINDS in src/types.ts.
const ASSIGNEE_DECIDED_KINDS = new Set(["agent", "runner", "deferred"]);

/** The assignee of a finished task, when its status kind says the assignee ended it. */
function assigneeThatDecided(task: unknown): string | null {
  const kind = stringField(task, "statusKind");
  return kind && ASSIGNEE_DECIDED_KINDS.has(kind) ? agentField(task, "agentId") : null;
}

/**
 * What a run row refers to: the initiating agent and a short subject.
 *
 * The initiating agent is the agent whose own request caused the event. Record it only from
 * verified request data: `requestInfo`, the dispatch's `initiatorAgentId`, or a field that the
 * server fills from the caller. Never use the assignee or the creator of a task as the
 * initiator: routing can assign a task to the Lead, and a follow-up inherits its creator.
 * People, integrations and system work have no initiating agent.
 *
 * The full payload is never stored. Subjects are short and secret-scrubbed.
 */
export function runContext(
  event: keyof SwarmEventMap,
  payload: unknown,
  initiatorAgentId?: string,
): RunContext {
  const requestAgent = agentField(payload, "requestInfo", "agentId");
  let agentId: string | null = null;
  let subject: string | null = null;
  switch (event) {
    case "pre.tool.call":
    case "post.tool.call":
      agentId = requestAgent;
      subject = `tool ${stringField(payload, "tool") ?? "?"}`;
      break;
    case "pre.task.create":
      agentId = requestAgent ?? (initiatorAgentId || null);
      subject = `${stringField(payload, "origin") ?? "?"}: ${snippet(field(payload, "description"))}`;
      break;
    case "post.task.blocked":
      // `requester.agentId` can be the task's stored creator. Only the blocked request counts.
      agentId = initiatorAgentId || null;
      subject = `${stringField(payload, "origin") ?? "?"}: ${stringField(payload, "extension", "name") ?? "?"}`;
      break;
    case "pre.task.followUp":
      agentId = assigneeThatDecided(field(payload, "completedTask"))
        ? agentField(payload, "workerAgentId")
        : null;
      subject =
        `task ${stringField(payload, "completedTask", "id") ?? "?"} ${stringField(payload, "status") ?? ""}`.trim();
      break;
    case "pre.task.steer":
      agentId = agentField(payload, "sender", "agentId");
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
      // The agent whose claim the budget refused.
      agentId = agentField(payload, "agentId");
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
      agentId = agentField(payload, "agentId");
      const taskId = stringField(payload, "taskId");
      subject = `keys ${stringField(payload, "keyType") ?? "?"}${taskId ? `: task ${taskId}` : ""}`;
      break;
    }
    // An agent-scoped memory is private: its id only, never its key.
    case "pre.memory.write": {
      // The writer is the caller of this write. Null for the operator key, a person or an extension.
      agentId = agentField(payload, "writer", "agentId");
      const scope = stringField(payload, "target", "scope") ?? "?";
      const target =
        stringField(payload, "target", "id") ??
        (scope === "swarm" ? stringField(payload, "target", "key") : null) ??
        "new";
      subject = `memory ${stringField(payload, "operation") ?? "?"} ${scope}: ${target}`;
      break;
    }
    // The scheduler fires a schedule, or a run-now request does. The event does not name that
    // caller, and the schedule's stored creator is not the initiator.
    case "pre.schedule.fire":
    case "post.schedule.fired": {
      const outcome = stringField(payload, "outcome");
      subject = `schedule ${stringField(payload, "schedule", "name") ?? "?"}: ${stringField(payload, "trigger") ?? "?"}${outcome ? ` ${outcome}` : ""}`;
      break;
    }
    // The heartbeat sweep starts remediation. The task's assignee is its subject.
    case "pre.heartbeat.remediate":
      subject = `task ${stringField(payload, "task", "id") ?? "?"} ${stringField(payload, "classification") ?? ""} -> ${stringField(payload, "proposedAction") ?? ""}`;
      break;
    default: {
      // The assignee reports progress and its own outcomes. A person, the Lead, a workflow or
      // the system can create, cancel, reopen, supersede or unassign the task.
      if (event === "post.task.progress") agentId = agentField(payload, "task", "agentId");
      if (
        event === "post.task.completed" ||
        event === "post.task.failed" ||
        event === "post.task.skipped"
      ) {
        agentId = assigneeThatDecided(field(payload, "task"));
      }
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

async function markSuccess(loaded: LoadedExtension): Promise<void> {
  if (loaded.record.consecutiveFailures === 0 && loaded.record.lastError === null) return;
  try {
    const next = await setExtensionState(loaded.record.id, {
      consecutiveFailures: 0,
      lastError: null,
    });
    if (next) loaded.record = next;
  } catch (error) {
    console.error(
      "[extensions] Failed to reset failure count:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}

async function markFailure(
  loaded: LoadedExtension,
  event: keyof SwarmEventMap,
  error: unknown,
  durationMs: number,
  payload?: unknown,
  initiatorAgentId?: string,
): Promise<void> {
  const timedOut = error instanceof ExtensionTimeoutError;
  const message = scrubSecrets(error instanceof Error ? error.message : String(error));
  await writeRun(
    loaded,
    event,
    timedOut ? "timeout" : "error",
    durationMs,
    message,
    runContext(event, payload, initiatorAgentId),
  );
  try {
    const next = await recordExtensionFailure(
      loaded.record.id,
      message,
      positiveEnv("EXTENSION_MAX_CONSECUTIVE_FAILURES", 5),
    );
    if (!next) return;
    loaded.record = next;
    if (next.status === "auto-disabled") {
      revokeExtensionCredentials(next.id);
      unregister(next.id);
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
  initiatorAgentId?: string,
): Promise<{ ok: true; result: unknown; durationMs: number } | { ok: false }> {
  const controller = new AbortController();
  const invocations = activeInvocations.get(loaded) ?? new Set<AbortController>();
  activeInvocations.set(loaded, invocations);
  invocations.add(controller);
  const startedAt = Date.now();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
        once: true,
      });
      timeout = setTimeout(
        () => {
          controller.abort(new ExtensionTimeoutError());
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
              handler.handler(payload as never, buildCtx(loaded, event, controller.signal)),
            ),
            aborted,
          ]);
          const blocked =
            event.startsWith("pre.") &&
            typeof result === "object" &&
            result !== null &&
            "action" in result &&
            result.action === "block" &&
            "reason" in result &&
            typeof result.reason === "string";
          span.setAttribute("extension.outcome", blocked ? "blocked" : "ok");
          return result;
        } catch (error) {
          span.setAttribute(
            "extension.outcome",
            error instanceof ExtensionTimeoutError ? "timeout" : "error",
          );
          throw error;
        }
      },
      {
        "extension.id": loaded.record.id,
        "extension.name": loaded.record.name,
        "extension.event": event,
      },
    );
    const durationMs = Date.now() - startedAt;
    return { ok: true, result, durationMs };
  } catch (error) {
    controller.abort(new ExtensionAbortedError());
    if (error instanceof ExtensionAbortedError) return { ok: false };
    await markFailure(loaded, event, error, Date.now() - startedAt, payload, initiatorAgentId);
    return { ok: false };
  } finally {
    controller.abort(new ExtensionAbortedError());
    invocations.delete(controller);
    if (invocations.size === 0) activeInvocations.delete(loaded);
    if (timeout) clearTimeout(timeout);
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
  const previous = unregister(loaded.record.id);
  if (previous && previous.record.activeVersion !== loaded.record.activeVersion)
    revokeExtensionCredentials(loaded.record.id);
  registry.set(loaded.record.id, loaded);
}

export function unregister(extensionId: string): LoadedExtension | undefined {
  const loaded = registry.get(extensionId);
  registry.delete(extensionId);
  if (loaded)
    for (const controller of activeInvocations.get(loaded) ?? [])
      controller.abort(new ExtensionAbortedError());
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
  for (const { loaded, handler } of handlers) {
    if (registry.get(loaded.record.id) !== loaded) continue;
    const run = await runHandler(
      loaded,
      handler,
      event,
      opts?.isolatePayload ? structuredClone(currentPayload) : currentPayload,
      opts?.timeoutMs,
      opts?.initiatorAgentId,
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
        runContext(event, currentPayload, opts?.initiatorAgentId),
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
        runContext(event, currentPayload, opts?.initiatorAgentId),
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
          runContext(event, currentPayload, opts?.initiatorAgentId),
        );
      } catch (error) {
        await markFailure(
          loaded,
          event,
          error,
          run.durationMs,
          currentPayload,
          opts?.initiatorAgentId,
        );
      }
      continue;
    }
    await markFailure(
      loaded,
      event,
      new Error("Extension pre handler returned an invalid result"),
      run.durationMs,
      currentPayload,
      opts?.initiatorAgentId,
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
  await withSpan(
    `extension.dispatch ${event}`,
    async (span) => {
      let failed = 0;
      for (const { loaded, handler } of handlers) {
        if (registry.get(loaded.record.id) !== loaded) continue;
        const run = await runHandler(
          loaded,
          handler,
          event,
          payload,
          undefined,
          opts?.initiatorAgentId,
        );
        if (run.ok) {
          await markSuccess(loaded);
          await writeRun(
            loaded,
            event,
            "continue",
            run.durationMs,
            undefined,
            runContext(event, payload, opts?.initiatorAgentId),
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
