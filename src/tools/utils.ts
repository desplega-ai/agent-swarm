import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  AnySchema,
  SchemaOutput,
  ShapeOutput,
  ZodRawShapeCompat,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import {
  getParseErrorMessage,
  normalizeObjectSchema,
  safeParseAsync,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { upsertKv } from "../be/db";
import { bindLoopPath } from "../be/event-loop-lag";
import {
  DETACH_TOOL,
  ResourceConflictError,
  ResourceForbiddenError,
  ResourceManagedError,
  ResourceNotFoundError,
} from "../be/resources/errors";
import { getStorage } from "../be/storage";
import { MCP_OVERFLOW_NAMESPACE, mcpOverflowNamespace } from "../kv-overflow";
import { joinKvPath, type KvShapeEntry, splitKvPath, summarizeKvShape } from "../kv-view";
import { recordToolLinks } from "../links/from-tool";
import { withSpan } from "../otel";
import { COLOR_LITERAL_THRESHOLD } from "../pages/color-literals";
import type { PermissionVerb } from "../rbac/permissions";
import type { ExtensionPrincipal } from "../rbac/types";
import { SCRIPT_LONG_TIMEOUT_HINT_MS } from "../scripts-runtime/executors/types";
import {
  DEFAULT_MODEL_TIER_MAP,
  isTerminalTaskStatus,
  type ModelTier,
  type ProviderName,
} from "../types";
import { scrubObject, scrubSecrets } from "../utils/secret-scrubber";
import {
  TELEMETRY_OMITTED,
  telemetryOmitsToolResult,
  telemetryToolArgs,
} from "../utils/tool-telemetry-redaction";

type Meta = RequestHandlerExtra<ServerRequest, ServerNotification>;

const scriptSdkRequestOrigins = new WeakSet<object>();
const extensionRequestOrigins = new WeakSet<object>();
const extensionRequestPrincipals = new WeakMap<object, ExtensionPrincipal>();

export function markScriptSdkRequestOrigin<T extends object>(meta: T): T {
  scriptSdkRequestOrigins.add(meta);
  return meta;
}

/** `principal`: the extension acts as itself (principal mode); absent for a legacy `ext:` agent. */
export function markExtensionRequestOrigin<T extends object>(
  meta: T,
  principal?: ExtensionPrincipal,
): T {
  extensionRequestOrigins.add(meta);
  if (principal) extensionRequestPrincipals.set(meta, principal);
  return meta;
}

export type RequestInfo = {
  sessionId: string | undefined;
  agentId: string | undefined;
  /** Calling worker process, when multi-runtime mode is on. */
  runtimeInstanceId: string | undefined;
  sourceTaskId: string | undefined;
  /** Claim epoch stamped on the worker's MCP session headers (`X-Task-Claim-Epoch`). */
  taskClaimEpoch?: number;
  /**
   * Task for audit attribution only: `sourceTaskId`, else the
   * `X-Audit-Source-Task-Id` header script `ctx.swarm` calls send. Use it only
   * for a `created_by` / `updated_by` value; never as task context, a
   * requester, or an authorization identity (those use `sourceTaskId`).
   */
  auditSourceTaskId: string | undefined;
  contextKey: string | undefined;
  /** `native`: a harness built-in tool call reported through `POST /api/tool-hooks`. */
  callOrigin: "mcp" | "script-sdk" | "extension" | "native";
  /** The worker harness (`claude`, `codex`, `opencode`, `pi`); set on native calls. */
  harness?: string;
};

const requestInfoExtensions = new WeakMap<RequestInfo, ExtensionPrincipal>();

/**
 * The extension principal of a call from a principal-mode extension (src/extensions/principal.ts),
 * or undefined. Such a call has no `agentId`: a tool that checks its caller asks `can()` with
 * this principal. Kept off `RequestInfo` itself, so a hook payload never carries it; a copy of
 * the object has none and is refused like any call without an agent.
 */
export function requestExtension(info: RequestInfo): ExtensionPrincipal | undefined {
  return requestInfoExtensions.get(info);
}

/**
 * The request info of a call that the server makes on its own for a principal-mode extension,
 * for example the task of its agent-task schedule: no agent, no session, and the extension as
 * the caller (`requestExtension`).
 */
export function extensionRequestInfo(extension: ExtensionPrincipal): RequestInfo {
  const info: RequestInfo = {
    sessionId: undefined,
    agentId: undefined,
    runtimeInstanceId: undefined,
    sourceTaskId: undefined,
    auditSourceTaskId: undefined,
    contextKey: undefined,
    callOrigin: "extension",
  };
  requestInfoExtensions.set(info, extension);
  return info;
}

export const getRequestInfo = (req: Meta): RequestInfo => {
  const agentIdHeader = req.requestInfo?.headers?.["x-agent-id"];
  const sourceTaskIdHeader = req.requestInfo?.headers?.["x-source-task-id"];
  const taskClaimEpochHeader = req.requestInfo?.headers?.["x-task-claim-epoch"];
  const auditSourceTaskIdHeader = req.requestInfo?.headers?.["x-audit-source-task-id"];
  const contextKeyHeader = req.requestInfo?.headers?.["x-context-key"];
  const runtimeHeader = req.requestInfo?.headers?.["x-runtime-instance-id"];
  const runtimeInstanceId = Array.isArray(runtimeHeader) ? runtimeHeader[0] : runtimeHeader;

  let agentId: string | undefined;
  if (Array.isArray(agentIdHeader)) {
    agentId = agentIdHeader?.[0];
  } else if (typeof agentIdHeader === "string") {
    agentId = agentIdHeader;
  }

  let sourceTaskId: string | undefined;
  if (Array.isArray(sourceTaskIdHeader)) {
    sourceTaskId = sourceTaskIdHeader?.[0];
  } else if (typeof sourceTaskIdHeader === "string") {
    sourceTaskId = sourceTaskIdHeader;
  }

  let contextKey: string | undefined;
  if (Array.isArray(contextKeyHeader)) {
    contextKey = contextKeyHeader?.[0];
  } else if (typeof contextKeyHeader === "string") {
    contextKey = contextKeyHeader;
  }

  let taskClaimEpoch: number | undefined;
  const rawClaimEpoch = Array.isArray(taskClaimEpochHeader)
    ? taskClaimEpochHeader[0]
    : taskClaimEpochHeader;
  if (typeof rawClaimEpoch === "string" && /^\d+$/.test(rawClaimEpoch.trim())) {
    const parsedEpoch = Number(rawClaimEpoch.trim());
    if (Number.isSafeInteger(parsedEpoch) && parsedEpoch >= 0) {
      taskClaimEpoch = parsedEpoch;
    }
  }

  const info: RequestInfo = {
    sessionId: req.sessionId || undefined,
    agentId,
    runtimeInstanceId: typeof runtimeInstanceId === "string" ? runtimeInstanceId : undefined,
    sourceTaskId,
    taskClaimEpoch,
    auditSourceTaskId:
      sourceTaskId ??
      (Array.isArray(auditSourceTaskIdHeader)
        ? auditSourceTaskIdHeader[0]
        : typeof auditSourceTaskIdHeader === "string"
          ? auditSourceTaskIdHeader
          : undefined),
    contextKey,
    callOrigin: extensionRequestOrigins.has(req)
      ? "extension"
      : scriptSdkRequestOrigins.has(req)
        ? "script-sdk"
        : "mcp",
  };
  const extension = extensionRequestPrincipals.get(req);
  if (extension) requestInfoExtensions.set(info, extension);
  return info;
};

const PREVIEW_LIMIT = 500;

function previewValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    if (!serialized) return undefined;
    const scrubbed = scrubSecrets(serialized);
    return scrubbed.length > PREVIEW_LIMIT ? `${scrubbed.slice(0, PREVIEW_LIMIT)}...` : scrubbed;
  } catch {
    return "[unserializable]";
  }
}

function toolRequestAttributes(name: string, requestInfo: RequestInfo, meta: Meta, args?: unknown) {
  // Claude Code names the tool_use in `_meta`; the worker's `worker.mcp.tool`
  // span carries the same id, so a trace view can stack the two.
  const toolUseId = meta._meta?.["claudecode/toolUseId"];
  return {
    "mcp.tool.name": name,
    "mcp.session.id": requestInfo.sessionId,
    "agent.id": requestInfo.agentId,
    "agentswarm.task.id": requestInfo.sourceTaskId,
    "agentswarm.tool.call_id": typeof toolUseId === "string" ? toolUseId : undefined,
    "agentswarm.tool.args_preview": previewValue(telemetryToolArgs(name, args)),
  };
}

function toolResultAttributes(name: string, result: CallToolResult) {
  return {
    "mcp.tool.result_content_count": Array.isArray(result.content) ? result.content.length : 0,
    "mcp.tool.is_error": result.isError ?? false,
    "agentswarm.tool.result_preview": telemetryOmitsToolResult(name)
      ? TELEMETRY_OMITTED
      : previewValue(result.content),
  };
}

/**
 * Canonical result every swarm MCP tool returns. The registrar — not the tool —
 * composes the wire-level CallToolResult from it, so the text channel and
 * structuredContent can never diverge (see runbooks/mcp-tool-results.md for the
 * per-harness evidence behind this contract).
 */
export type SwarmToolData = Record<string, unknown>;

export type SwarmToolTruncation = {
  truncated: true;
  fullValueAt: string;
  originalBytes: number;
  limitBytes: number;
  retrieval: string;
  /** Biggest branches of the stored value; each `path` is a kv-get `path`. */
  shape?: KvShapeEntry[];
};

export type SwarmToolResult<TData extends SwarmToolData = SwarmToolData> = {
  /** Truthful outcome. Becomes `isError = !ok` and `structuredContent.success`. */
  ok: boolean;
  /** One-line summary. Required, non-empty — the first thing every harness shows the model. */
  message: string;
  /** Model-needed payload rendering (tables, lists, error detail). Appended to the text channel. */
  details?: string;
  /** Structured payload, spread into structuredContent alongside the envelope keys. */
  data?: TData;
  /** Single-sentence conditional steer, appended to BOTH channels. */
  nudge?: string;
  /** Ctx-control metadata attached centrally when the full wire result is spilled. */
  truncation?: SwarmToolTruncation;
  /**
   * Keeps `details` out of structuredContent when that channel already
   * carries `data` verbatim. ctx-control sets it when the duplicate rendering
   * is what pushes a result over the size budget; a tool may set it when its
   * `details` is derived from `data` only (Claude Code sends the model only the
   * structured channel of a success). The text channel keeps `details`, and
   * script and extension callers keep it in both channels.
   */
  omitStructuredDetails?: boolean;
  /**
   * Skip the finalize pipeline's secret scrubbing for this result. ONLY for
   * deliberate credential-reveal branches (oauth-access-token, script-apis
   * create/rotate, get-config includeSecrets) whose entire purpose is handing
   * the agent a secret — the central scrubber would otherwise redact the
   * reveal. Everything else stays scrubbed.
   */
  allowSecretEgress?: boolean;
};

export const toolOk = <TData extends SwarmToolData = SwarmToolData>(
  message: string,
  extras: Omit<SwarmToolResult<TData>, "ok" | "message"> = {},
): SwarmToolResult<TData> => ({ ok: true, message, ...extras });

/**
 * `notes` as a result's `details`, after the JSON of `data`. A `details` string
 * replaces the text channel's data fallback, so without the JSON a text-only
 * harness would lose the receipt (ids, task status) behind a warning.
 */
export function detailsWithData(
  data: SwarmToolData | undefined,
  notes: string[],
): string | undefined {
  if (notes.length === 0) return undefined;
  const json = data && Object.keys(data).length > 0 ? JSON.stringify(data, null, 2) : "";
  return [json, notes.join("\n")].filter(Boolean).join("\n\n");
}

export const toolErr = <TData extends SwarmToolData = SwarmToolData>(
  message: string,
  extras: Omit<SwarmToolResult<TData>, "ok" | "message"> = {},
): SwarmToolResult<TData> => ({ ok: false, message, ...extras });

/**
 * The tool error of a refused resource operation (src/be/resources), or null
 * when `error` is not one of its refusals. A RESTRICT_WORKER_WRITES refusal
 * carries `data` and `reason: "worker_write_restricted"`. A managed-lock refusal
 * carries `data` and `reason: "managed_by_extension"`.
 */
export function resourceErrorToToolErr(
  error: unknown,
  data: SwarmToolData = {},
): SwarmToolResult | null {
  if (error instanceof ResourceManagedError) return managedToolErr(managedRefusal(error), data);
  if (error instanceof ResourceConflictError) return toolErr(error.message);
  if (error instanceof ResourceNotFoundError) return toolErr(error.toolMessage);
  if (!(error instanceof ResourceForbiddenError)) return null;
  return toolErr(
    error.toolMessage,
    error.restricted ? { data: { ...data, reason: "worker_write_restricted" } } : undefined,
  );
}

/** A managed-lock refusal: a ResourceManagedError, or the 409 body of the HTTP API. */
export type ManagedRefusal = {
  message: string;
  code: string;
  kind: string;
  id: string;
  extensionId: string;
  extensionName: string;
  fields: readonly string[];
};

/** The refusal record of an in-process ResourceManagedError. */
export function managedRefusal(error: ResourceManagedError): ManagedRefusal {
  return {
    message: error.message,
    code: error.code,
    kind: error.kind,
    id: error.asset.id,
    extensionId: error.extension.id,
    extensionName: error.extension.name,
    fields: error.fields,
  };
}

/** The tool error of a managed-lock refusal: the message names the detach tool. */
export function managedToolErr(refusal: ManagedRefusal, data: SwarmToolData = {}): SwarmToolResult {
  return toolErr(refusal.message, {
    data: {
      ...data,
      reason: refusal.code,
      kind: refusal.kind,
      id: refusal.id,
      extensionId: refusal.extensionId,
      extensionName: refusal.extensionName,
      // A copy: the result serializer prints a second reference to one array as "[Circular]".
      fields: [...refusal.fields],
      detachTool: DETACH_TOOL,
    },
  });
}

/**
 * Envelope keys the registrar writes into structuredContent for every tool.
 * Output schemas must include these and must be LOOSE (`z.looseObject`):
 * plain `z.object` emits `additionalProperties: false`, which makes
 * client-side validators (opencode's official-SDK client) reject the spread
 * `data` keys after the write already landed.
 */
const swarmToolTruncationSchema = z.looseObject({
  truncated: z.literal(true),
  fullValueAt: z.string(),
  originalBytes: z.number(),
  limitBytes: z.number(),
  retrieval: z.string(),
  shape: z
    .array(
      z.looseObject({
        path: z.string().optional(),
        type: z.string().optional(),
        bytes: z.number().optional(),
        items: z.number().optional(),
      }),
    )
    .optional(),
});

export const swarmToolEnvelopeShape = {
  success: z.boolean(),
  message: z.string(),
  details: z.string().optional(),
  nudge: z.string().optional(),
  truncation: swarmToolTruncationSchema.optional(),
};

/** Build a permissive output schema: envelope + optional tool-specific data shape. */
export const swarmToolOutputSchema = <S extends z.ZodRawShape>(dataShape?: S) =>
  z.looseObject({ ...swarmToolEnvelopeShape, ...(dataShape ?? ({} as S)) });

const SCRIPT_AUTHORING_NUDGE =
  "Scripts must `export default async function (args, ctx)` — args FIRST, ctx second; run script-query-types (no name) for the full ctx/SDK type surface, and see the `swarm-scripts` skill for authoring patterns.";
const SCRIPT_RUN_TIMEOUT_NUDGE =
  "This one-off script timed out; use `launch-script-run` with bounded journaled steps for a durable run instead.";
export const WORKFLOW_LONG_SCRIPT_TIMEOUT_NUDGE =
  "This workflow keeps a script node blocking for over two minutes; use `launch-script-run` with bounded journaled steps for durable one-off work instead.";

export type LongScriptTimeoutHint = {
  nodeId: string;
  field: "timeout" | "timeoutMs";
  value: number;
};

export function findLongScriptTimeoutHint(nodes: unknown): LongScriptTimeoutHint | undefined {
  if (!Array.isArray(nodes)) return undefined;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const { id, type, config } = node as { id?: unknown; type?: unknown; config?: unknown };
    if (typeof id !== "string" || !config || typeof config !== "object") continue;
    const field = type === "script" ? "timeout" : type === "swarm-script" ? "timeoutMs" : undefined;
    if (!field) continue;
    const value = (config as Record<string, unknown>)[field];
    if (typeof value === "number" && value > SCRIPT_LONG_TIMEOUT_HINT_MS) {
      return { nodeId: id, field, value };
    }
  }
  return undefined;
}

// Only steer on failures plausibly caused by the script itself (typecheck or
// runtime) — on lookup/transport/authorization errors the authoring advice
// distracts from the reported problem.
const scriptAuthoringNudge = (r: SwarmToolResult): string | undefined =>
  !r.ok && /Typecheck failed:|Script run .*failed/.test(r.message)
    ? SCRIPT_AUTHORING_NUDGE
    : undefined;

const scriptRunNudge = (r: SwarmToolResult): string | undefined => {
  const body = (r.data as { data?: { error?: unknown } } | undefined)?.data;
  if (!r.ok && body?.error === "object busy") {
    return "object busy: retry the call later, do not loop.";
  }
  // nudgeMiddleware permits exactly one steer: timeout durability is more
  // specific than the generic authoring-contract advice, which stays fallback.
  return !r.ok && body?.error === "timeout" ? SCRIPT_RUN_TIMEOUT_NUDGE : scriptAuthoringNudge(r);
};

const SLACK_API_DISK_NUDGE =
  "That path is on the API server's disk, not in your container — call this from a task you own (or pass its taskId) to get the file as a task attachment with a fetchCommand.";

const slackDownloadFileNudge = (r: SwarmToolResult): string | undefined =>
  r.ok && (r.data as { savedPath?: unknown } | undefined)?.savedPath
    ? SLACK_API_DISK_NUDGE
    : undefined;

const slackReadNudge = (r: SwarmToolResult): string | undefined => {
  if (!r.ok) return undefined;
  const messages = (r.data as { messages?: Array<{ files?: Array<{ localPath?: unknown }> }> })
    ?.messages;
  return messages?.some((m) => m.files?.some((f) => Boolean(f.localPath)))
    ? SLACK_API_DISK_NUDGE
    : undefined;
};

// Sole caller (storeProgressBlockedWaitingNudge) only reaches this once ms is
// past BLOCKED_WAITING_MIN_ELAPSED_MS (3 minutes), so there's no sub-minute case.
function formatIdleDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h${remMinutes}m` : `${hours}h`;
}

const storeProgressBlockedWaitingNudge = (r: SwarmToolResult): string | undefined => {
  if (!r.ok) return undefined;
  const ms = (r.data as { blockedWaitingElapsedMs?: unknown } | undefined)?.blockedWaitingElapsedMs;
  if (typeof ms !== "number") return undefined;
  return `That reads as blocked-waiting, ${formatIdleDuration(ms)} since your last update — keep working if you can, and if the wait is genuinely long, defer-task is one way to resume later instead of polling.`;
};

/** One steer per noise-floor rule (src/be/memory/task-learning.ts), each naming the fix. */
const LEARNING_NOISE_FLOOR_NUDGES: Record<string, string> = {
  "too-short":
    'That learning was too short to hold a lesson; resend it as a title line, then the rule as "When X, do Y", or drop it if it is only status.',
  "repeats-progress":
    'That learning restates this call\'s progress or output; resend only the rule the next agent should follow ("When X, do Y"), or drop it.',
};

/** Once per task, while the agent still works, so following it costs no extra turn. */
const NOTHING_LINKED_NUDGE =
  "If this work is about something the swarm knows or a web address (a customer row, a PR, a page), pass it in `about` on your next store-progress.";

const storeProgressNudge = (r: SwarmToolResult): string | undefined => {
  const learning = (
    r.data as
      | { learning?: { status?: unknown; memoryId?: unknown; noiseFloor?: unknown } }
      | undefined
  )?.learning;
  // nudgeMiddleware permits exactly one steer: the learning steers name a
  // concrete fix, so they win over the blocked-waiting reminder, duplicate first.
  if (r.ok && learning?.status === "duplicate" && typeof learning.memoryId === "string") {
    return `That learning repeats memory ${learning.memoryId}; if your text adds something, memory-edit that memory instead of storing a new one.`;
  }
  const noiseSteer =
    r.ok && learning?.status === "failed" && typeof learning.noiseFloor === "string"
      ? LEARNING_NOISE_FLOOR_NUDGES[learning.noiseFloor]
      : undefined;
  if (noiseSteer) return noiseSteer;
  return (
    storeProgressBlockedWaitingNudge(r) ??
    (r.ok && (r.data as { nothingLinked?: unknown } | undefined)?.nothingLinked === true
      ? NOTHING_LINKED_NUDGE
      : undefined)
  );
};

const workflowLongScriptTimeoutNudge = (r: SwarmToolResult): string | undefined => {
  if (!r.ok) return undefined;
  const hint = (r.data as { longScriptTimeoutHint?: unknown } | undefined)?.longScriptTimeoutHint;
  return hint ? WORKFLOW_LONG_SCRIPT_TIMEOUT_NUDGE : undefined;
};

/** Result extra for a tool that received `modelTier` (runbooks/model-tiers.md § Model profiles). */
export type ModelTierDeprecated = { tier: ModelTier; suggestedProfile: string | null };

export const modelTierDeprecatedOutputSchema = z.looseObject({
  tier: z.string().optional(),
  suggestedProfile: z.string().nullable().optional(),
});

/**
 * `modelTier` is an alias for the seeded `<harness>-<tier>` profile. The
 * suggestion is null when the harness is unknown (a pool task) or has no seed
 * for the tier (acp).
 */
export function modelTierDeprecation(
  tier: ModelTier | null | undefined,
  harness: ProviderName | null | undefined,
): ModelTierDeprecated | undefined {
  if (!tier) return undefined;
  const seeded = harness ? Boolean(DEFAULT_MODEL_TIER_MAP[harness]?.[tier]) : false;
  return { tier, suggestedProfile: seeded ? `${harness}-${tier}` : null };
}

const modelTierDeprecatedNudge = (r: SwarmToolResult): string | undefined => {
  if (!r.ok) return undefined;
  const note = (
    r.data as { modelTierDeprecated?: { tier?: unknown; suggestedProfile?: unknown } } | undefined
  )?.modelTierDeprecated;
  if (!note) return undefined;
  const profile =
    typeof note.suggestedProfile === "string"
      ? note.suggestedProfile
      : `<harness>-${String(note.tier)}`;
  return `modelTier is deprecated: pass modelGroup "${String(note.tier)}" (the tier's group) or profile "${profile}" (same model).`;
};

/**
 * One call can fall into more than one create_page trap, and a result carries
 * one nudge, so this entry joins one sentence per trap that applies: a
 * design version 1 page that uses the design system, theme tokens that set
 * light colors only, and hardcoded colors. The tool computes the flags.
 */
const createPageNudge = (r: SwarmToolResult): string | undefined => {
  if (!r.ok) return undefined;
  const data = r.data as
    | {
        designVersion?: unknown;
        usesDesignSystem?: unknown;
        lightOnlyColors?: unknown;
        colorLiteralCount?: unknown;
        designSystemStatus?: unknown;
      }
    | undefined;
  const count = data?.colorLiteralCount;
  const sentences = [
    data?.designSystemStatus === "none"
      ? "This org has no design system yet, so the page uses the default look. Ask the requester once for a site URL, a preset or a CSS block, build a preview with the design-system-seed script, and save it with design-system-set after they approve; if they say no, call design-system-set with status declined so nobody asks again."
      : undefined,
    data?.designVersion === 1 && data.usesDesignSystem === true
      ? "This page is on designVersion 1 (the original look), so design system classes, tokens and themes have no effect. Pass designVersion: 2."
      : undefined,
    data?.lightOnlyColors === true
      ? "Your themeTokens set colors for light mode only. Dark mode keeps the preset's dark colors; add a dark map (or a .dark block) to restyle it too."
      : undefined,
    typeof count === "number" && count >= COLOR_LITERAL_THRESHOLD
      ? `This page hardcodes ${count} color values. Use theme tokens (var(--color-primary), bg-primary, text-muted-foreground) so theme and dark-mode switches restyle it. Until then the page stays light in a dark dashboard.`
      : undefined,
  ].filter((sentence) => sentence !== undefined);
  return sentences.length > 0 ? sentences.join(" ") : undefined;
};

/**
 * Central conditional nudges, keyed by tool name. Applied by the finalize
 * pipeline when the tool did not set an explicit nudge. Keep entries to a
 * single sentence; derive only from already-scrubbed result fields.
 */
/** An action run still going: wait on it with app-action-status, never a sleep loop. */
const appActionRunningNudge = (r: SwarmToolResult): string | undefined =>
  (r.data as { run?: { settled?: unknown } } | undefined)?.run?.settled === false
    ? "The run is still going: call `app-action-status` with `waitSeconds: 25` until `run.settled` is true, instead of sleeping or polling app rows."
    : undefined;

const restrictedWriteNudge = (r: SwarmToolResult): string | undefined =>
  !r.ok && r.data?.reason === "worker_write_restricted"
    ? "If the tool requires a lead, send the lead the exact tool call and arguments for the change."
    : undefined;

export const NUDGES: Record<string, (result: SwarmToolResult) => string | undefined> = {
  "app-action-run": appActionRunningNudge,
  "app-action-status": appActionRunningNudge,
  "defer-task": (r) =>
    r.ok ? "Stop working on this task now; the wake-up task will carry your note." : undefined,
  "store-progress": storeProgressNudge,
  "script-run": scriptRunNudge,
  "script-upsert": scriptAuthoringNudge,
  "launch-script-run": scriptAuthoringNudge,
  "get-script-run": scriptAuthoringNudge,
  "create-workflow": (r) => restrictedWriteNudge(r) ?? workflowLongScriptTimeoutNudge(r),
  "update-workflow": (r) => restrictedWriteNudge(r) ?? workflowLongScriptTimeoutNudge(r),
  "patch-workflow": (r) => restrictedWriteNudge(r) ?? workflowLongScriptTimeoutNudge(r),
  "patch-workflow-node": (r) => restrictedWriteNudge(r) ?? workflowLongScriptTimeoutNudge(r),
  "slack-download-file": slackDownloadFileNudge,
  "send-task": modelTierDeprecatedNudge,
  "task-action": modelTierDeprecatedNudge,
  "create-schedule": (r) => restrictedWriteNudge(r) ?? modelTierDeprecatedNudge(r),
  "update-schedule": (r) => restrictedWriteNudge(r) ?? modelTierDeprecatedNudge(r),
  "patch-schedule": (r) => restrictedWriteNudge(r) ?? modelTierDeprecatedNudge(r),
  "delete-workflow": restrictedWriteNudge,
  "delete-schedule": restrictedWriteNudge,
  "slack-read": slackReadNudge,
  "data-query": (r) => {
    if (!r.ok) return undefined;
    const d = r.data as { truncated?: boolean; rowCount?: number; output?: string } | undefined;
    if (d?.truncated)
      return "Truncated: aggregate in SQL (GROUP BY, LIMIT) instead of raising maxRows.";
    return d?.output === "rows" && (d.rowCount ?? 0) > 20
      ? "Handing these rows to a person? Re-run with `card: true` or `sheet: {path}` instead of pasting them."
      : undefined;
  },
  create_page: createPageNudge,
  "script-search": (r) => {
    if (!r.ok) return undefined;
    // proxyScriptsApi wraps the parsed HTTP body as data = { status, data },
    // so the results array lives one level down.
    const body = (r.data as { data?: { results?: unknown[] } } | undefined)?.data;
    const results = body?.results;
    return Array.isArray(results) && results.length === 0
      ? "No scripts matched — the catalog ships seeded example scripts; re-run script-search with an empty query to list them."
      : undefined;
  },
  "memory-search": (r) => {
    if (!r.ok) return undefined;
    const results = (r.data as { results?: Array<{ rateHint?: unknown }> } | undefined)?.results;
    return Array.isArray(results) && results.some((entry) => Boolean(entry?.rateHint))
      ? "Rate memories that help or mislead you with memory_rate."
      : undefined;
  },
  "app-get": (r) => {
    if (!r.ok) return undefined;
    const definition = (
      r.data as { app?: { definition?: { queries?: object; actions?: object } } | null } | undefined
    )?.app?.definition;
    const hasQueries = Object.keys(definition?.queries ?? {}).length > 0;
    const hasActions = Object.keys(definition?.actions ?? {}).length > 0;
    return hasQueries || hasActions
      ? "Run `definition.queries` with `app-query` and supply each `$param` value. Invoke `definition.actions` with `app-action-run` through MCP or `POST /api/apps/<id>/actions/<name>` through REST. Sync actions refresh sources."
      : undefined;
  },
  // kv-get is spill-exempt (retrieval path), so oversized values reach the
  // harness whole and get natively truncated there. Steer big-value work
  // toward scripts, where the full value stays out of the model's context.
  "kv-get": (r) => {
    if (!r.ok) return undefined;
    const entry = (r.data as { entry?: { value?: unknown } | null } | undefined)?.entry;
    if (!entry) return undefined;
    const rendered =
      typeof entry.value === "string" ? entry.value : (JSON.stringify(entry.value) ?? "");
    return rendered.length > MCP_RESULT_WIRE_LIMIT_BYTES
      ? "Large value — your harness may truncate this result; re-call kv-get with path/offset/limit for a bounded slice, or process it in a script via ctx.swarm.kv_get."
      : undefined;
  },
};

/**
 * Per-channel budget: every harness reads ONE channel (text or structured,
 * runbook §3), so each channel must fit on its own. See `wireChannelBytes`.
 */
export const MCP_RESULT_WIRE_LIMIT_BYTES = 10_000;
export { MCP_OVERFLOW_NAMESPACE, mcpOverflowNamespace };
export const MCP_OVERFLOW_TTL_MS = 24 * 60 * 60 * 1_000;
// Floor for the prose preview while the array path sizes its arrays; the
// preview then grows into whatever budget the arrays leave.
const MCP_PROSE_PREVIEW_FLOOR_CHARS = 1_200;

type FinalizeContext = {
  toolName: string;
  agentId: string | undefined;
  callOrigin: RequestInfo["callOrigin"];
};
type FinalizeMiddleware = (
  result: SwarmToolResult,
  ctx: FinalizeContext,
) => SwarmToolResult | Promise<SwarmToolResult>;

const scrubMiddleware: FinalizeMiddleware = (result) =>
  result.allowSecretEgress ? result : scrubObject(result);

const nudgeMiddleware: FinalizeMiddleware = (result, ctx) => {
  if (result.nudge) return result;
  const nudge = NUDGES[ctx.toolName]?.(result);
  return nudge ? { ...result, nudge } : result;
};

/**
 * Compose the wire shape without applying size control. Ctx-control calls this
 * once to measure the complete text + structured result, then the finalizer
 * calls it again after any overflow replacement.
 */
function composeWireResult(r: SwarmToolResult): CallToolResult {
  const normalizedDetails = r.details?.trim() || undefined;

  // Text-channel completeness guarantee: when a tool sets data but no details,
  // render the data as JSON into the text channel. Most harnesses only ever
  // show the model content.text — without this fallback, a data-only payload
  // would be invisible there. Not copied into structuredContent.details (the
  // structured channel already carries data verbatim).
  const dataFallback =
    !normalizedDetails && r.data && Object.keys(r.data).length > 0
      ? JSON.stringify(r.data, null, 2)
      : undefined;

  // Payload LAST: harnesses truncate oversized text from the tail (or keep
  // head+tail), so message and nudge lead and a cut lands inside the payload
  // rendering — a truncated JSON prefix still shows its first key values.
  // A spill pointer follows the bounded preview; the text channel renders it
  // once, the structured channel carries only the `truncation` object.
  const text = [
    r.message,
    r.nudge,
    normalizedDetails ?? dataFallback,
    r.truncation ? renderTruncationPointer(r.truncation) : undefined,
  ]
    .filter((part): part is string => Boolean(part?.trim()))
    .join("\n\n");
  const structuredContent: Record<string, unknown> = {
    ...(r.data ?? {}),
    success: r.ok,
    message: r.message,
  };
  if (normalizedDetails && !r.omitStructuredDetails) structuredContent.details = normalizedDetails;
  if (r.nudge) structuredContent.nudge = r.nudge;
  if (r.truncation) structuredContent.truncation = r.truncation;

  return {
    content: [{ type: "text", text }],
    structuredContent,
    isError: !r.ok,
  };
}

function renderTruncationPointer(t: SwarmToolTruncation): string {
  const shape = t.shape?.length ? `\nShape: ${renderShape(t.shape)}` : "";
  return `Full value: ${t.fullValueAt} (${t.originalBytes} bytes)${shape}\nRetrieval: ${t.retrieval}`;
}

/**
 * Bytes the model sees from one wire result: the larger of the two channels.
 * pi/opencode/claude-managed read only `content.text`; Codex reads only the
 * JSON-encoded `structuredContent` (runbook §3). Summing both would spill a
 * result at half the payload any single harness actually receives.
 */
export function wireChannelBytes(wire: {
  content?: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: unknown;
}): number {
  const text = (wire.content ?? [])
    .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
    .join("");
  return Math.max(
    Buffer.byteLength(text, "utf8"),
    Buffer.byteLength(JSON.stringify(wire.structuredContent ?? {}), "utf8"),
  );
}

/** `wireChannelBytes` of the wire result a SwarmToolResult composes to. */
export function swarmToolResultBytes(r: SwarmToolResult): number {
  return wireChannelBytes(composeWireResult(r));
}

function fitsWireLimit(r: SwarmToolResult): boolean {
  return swarmToolResultBytes(r) <= MCP_RESULT_WIRE_LIMIT_BYTES;
}

/** A prefix of `source` that never ends on a lone high surrogate. */
function safePrefix(source: string, chars: number): string {
  const end = Math.min(chars, source.length);
  const code = source.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? source.slice(0, end - 1) : source.slice(0, end);
}

function previewWithMarker(source: string, chars: number): string {
  const preview = safePrefix(source, chars);
  const omitted = source.length - preview.length;
  return omitted > 0 ? `${preview}\n… [truncated ${omitted} chars]` : preview;
}

/**
 * Largest preview of `source` whose rendered result still fits the per-channel
 * budget (binary search on characters). Falls back to the empty preview when
 * nothing fits, so the pointer still goes out.
 */
function fillPreviewToBudget(
  source: string,
  render: (preview: string) => SwarmToolResult,
): SwarmToolResult {
  let low = 0;
  let high = source.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fitsWireLimit(render(previewWithMarker(source, mid)))) low = mid;
    else high = mid - 1;
  }
  return render(previewWithMarker(source, low));
}

function overflowKey(toolName: string, value: string): string {
  const safeToolName = toolName.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80);
  const hash = new Bun.CryptoHasher("sha256").update(value).digest("hex");
  return `v1/${safeToolName}/${hash}`;
}

/**
 * Point the model at a targeted fetch: the biggest array in the shape, else the
 * biggest object or string, which kv-get returns as a bounded, pageable slice.
 * A shape of only scalar leaves (a wide object) points at their parent object,
 * since kv-get rejects offset on a scalar.
 */
function overflowRetrieval(namespace: string, key: string, shape: KvShapeEntry[]): string {
  const target =
    shape.find((entry) => entry.type === "array") ??
    shape.find((entry) => entry.type === "object" || entry.type === "string") ??
    (shape[0] && { path: joinKvPath(splitKvPath(shape[0].path).slice(0, -1)) });
  if (!target) {
    return (
      `kv-get(${JSON.stringify({ namespace, key })}) returns the full value ` +
      `(your harness may truncate it); in a script, ctx.swarm.kv_get keeps it out of your context.`
    );
  }
  return (
    `kv-get(${JSON.stringify({ namespace, key, path: target.path, offset: 0 })}) returns a ` +
    `bounded page (nextOffset pages on; any Shape path works; no path = the full value). ` +
    `ctx.swarm.kv_get takes the same args in a script.`
  );
}

function formatBytes(bytes: number): string {
  return bytes >= 1_024 ? `${(bytes / 1_024).toFixed(1)}KB` : `${bytes}B`;
}

function renderShape(shape: KvShapeEntry[]): string {
  return shape
    .map((entry) => {
      const count =
        entry.items === undefined
          ? ""
          : entry.type === "array"
            ? `[${entry.items}]`
            : entry.type === "object"
              ? `{${entry.items} keys}`
              : ` ${entry.items} chars`;
      return `${entry.path} ${entry.type}${count} ${formatBytes(entry.bytes)}`;
    })
    .join("; ");
}

function canonicalOverflowPayload(toolName: string, result: SwarmToolResult): string {
  // `allowSecretEgress` deliberately bypasses the normal wire scrubber. Never
  // persist that escape hatch: overflow KV is readable by authenticated agents,
  // so the stored canonical payload is always scrubbed independently.
  const safe = result.allowSecretEgress ? scrubObject(result) : result;
  return JSON.stringify({
    version: 1,
    toolName,
    outcome: {
      ok: safe.ok,
      message: safe.message,
      ...(safe.details ? { details: safe.details } : {}),
      ...(safe.data ? { data: safe.data } : {}),
      ...(safe.nudge ? { nudge: safe.nudge } : {}),
    },
  });
}

/**
 * Tools the spill middleware must never rewrite. kv-get IS the retrieval path
 * for spilled values — bounding it would re-spill the read into a new pointer
 * and the full value could never leave the store over MCP. Its oversized
 * results go out whole; the harness applies its own truncation and the
 * kv-get nudge steers big-value processing toward scripts.
 *
 * script-get-types is the user MCP's type surface (src/server-user.ts): a user
 * has no kv to read a spill back from, and the declarations only help whole.
 */
export const CTX_CONTROL_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "kv-get",
  "script-get-types",
]);

type ArrayTarget = {
  path: string;
  parent: Record<string, unknown>;
  key: string;
  originalItems: unknown[];
};

function cloneResultData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneResultData);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      cloneResultData(child),
    ]),
  );
}

function collectArrayTargets(
  value: unknown,
  path: string,
  targets: ArrayTarget[],
  parent?: Record<string, unknown>,
  key?: string,
): void {
  if (Array.isArray(value)) {
    if (parent !== undefined && key !== undefined && value.length > 0) {
      targets.push({ path, parent, key, originalItems: value.slice() });
    }
    // Treat array elements as atomic records. Truncating a parent array is
    // clearer than independently truncating nested arrays in retained items.
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
    collectArrayTargets(
      child,
      `${path}.${childKey}`,
      targets,
      value as Record<string, unknown>,
      childKey,
    );
  }
}

function setArrayLength(target: ArrayTarget, length: number): void {
  target.parent[target.key] = target.originalItems.slice(0, length);
}

function currentArrayLength(target: ArrayTarget): number {
  const value = target.parent[target.key];
  return Array.isArray(value) ? value.length : 0;
}

function pruneBranchesWithoutArrays(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (!value || typeof value !== "object") return false;

  let containsArray = false;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (pruneBranchesWithoutArrays(child)) {
      containsArray = true;
    } else {
      delete (value as Record<string, unknown>)[key];
    }
  }
  return containsArray;
}

function arrayTruncationMessage(message: string, targets: ArrayTarget[]): string {
  const truncatedTargets = targets.filter(
    (target) => currentArrayLength(target) < target.originalItems.length,
  );
  if (truncatedTargets.length === 1) {
    const [target] = truncatedTargets;
    if (target) {
      const kept = currentArrayLength(target);
      const original = target.originalItems.length;
      const originalCount = new RegExp(`\\b${original}\\b`);
      if (originalCount.test(message)) {
        const rewritten = message.replace(originalCount, String(kept)).replace(/\.\s*$/, "");
        return `${rewritten} (truncated from ${original}; ${target.path} shortened in this bounded response).`;
      }
    }
  }
  const summaries = truncatedTargets.map(
    (target) =>
      `${currentArrayLength(target)} of ${target.originalItems.length} ${target.path} item(s)`,
  );
  if (summaries.length === 0) return message;
  return `${message} Returned ${summaries.join(", ")} in this bounded response.`;
}

function arrayPreservingOverflowResult(
  result: SwarmToolResult,
  data: SwarmToolData,
  targets: ArrayTarget[],
  truncation: SwarmToolTruncation,
  detailsPreview: string | undefined,
): SwarmToolResult {
  // The structured channel carries the shortened data verbatim, so `details`
  // (tool prose, or the data rendered for text-only harnesses) stays out of
  // it and each channel spends its own budget on payload.
  const details =
    detailsPreview ?? `JSON payload truncated in place:\n${JSON.stringify(data, null, 2)}`;
  return {
    ok: result.ok,
    message: arrayTruncationMessage(result.message, targets),
    details,
    data,
    nudge: result.nudge,
    truncation,
    omitStructuredDetails: true,
  };
}

/**
 * Prefer a short, valid prefix for array-shaped data over deleting the data
 * field wholesale. This prevents idiomatic `res.data.items ?? []` callers
 * from silently interpreting overflow as a genuine empty result.
 */
function truncateArraysInPlace(
  result: SwarmToolResult,
  truncation: SwarmToolTruncation,
): SwarmToolResult | undefined {
  if (!result.data) return undefined;
  const data = cloneResultData(result.data) as SwarmToolData;
  const targets: ArrayTarget[] = [];
  collectArrayTargets(data, "data", targets);
  if (targets.length === 0) return undefined;

  targets.sort(
    (a, b) =>
      Buffer.byteLength(JSON.stringify(b.originalItems), "utf8") -
      Buffer.byteLength(JSON.stringify(a.originalItems), "utf8"),
  );

  // Size the arrays against a fixed prose floor, then let the prose preview
  // grow into whatever budget the arrays leave.
  const prose = result.details?.trim() || undefined;
  const renderWith = (preview: string | undefined) =>
    arrayPreservingOverflowResult(result, data, targets, truncation, preview);
  const render = () =>
    renderWith(prose ? previewWithMarker(prose, MCP_PROSE_PREVIEW_FLOOR_CHARS) : undefined);
  const fits = () => fitsWireLimit(render());
  const finish = () => (prose ? fillPreviewToBudget(prose, renderWith) : render());

  for (const target of targets) {
    setArrayLength(target, 0);
    if (!fits()) continue;

    let low = 0;
    let high = target.originalItems.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      setArrayLength(target, mid);
      if (fits()) low = mid;
      else high = mid - 1;
    }
    setArrayLength(target, low);
    return finish();
  }

  if (fits()) return finish();

  // A large scalar sibling can keep the result oversized even after every
  // array is emptied. Prefer dropping those non-array branches over dropping
  // the array keys—the complete canonical result is already in overflow KV.
  pruneBranchesWithoutArrays(data);
  if (!fits()) return undefined;

  for (const target of targets) {
    let low = 0;
    let high = target.originalItems.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      setArrayLength(target, mid);
      if (fits()) low = mid;
      else high = mid - 1;
    }
    setArrayLength(target, low);
  }
  return finish();
}

const ctxControlMiddleware: FinalizeMiddleware = async (result, ctx) => {
  // Calls made through ctx.swarm.* execute inside a script sandbox, so their
  // response never enters the model's context. The script SDK has a separate,
  // much higher hard response limit to protect the sandbox heap.
  if (ctx.callOrigin === "script-sdk" || ctx.callOrigin === "extension") return result;
  if (CTX_CONTROL_EXEMPT_TOOLS.has(ctx.toolName)) return result;

  const fullWireBytes = swarmToolResultBytes(result);
  if (fullWireBytes <= MCP_RESULT_WIRE_LIMIT_BYTES) {
    return result;
  }

  // Lossless first: tools like script-run put the payload in `data` AND a
  // rendering of it in `details`, so structuredContent carries it twice. That
  // channel stays self-sufficient with `data` alone; drop the duplicate there
  // before spilling anything.
  if (result.details?.trim() && result.data && Object.keys(result.data).length > 0) {
    const deduped: SwarmToolResult = { ...result, omitStructuredDetails: true };
    if (fitsWireLimit(deduped)) return deduped;
  }

  const storedValue = canonicalOverflowPayload(ctx.toolName, result);
  // Paths are relative to the stored value, so each one is a kv-get `path`.
  const shape = summarizeKvShape(JSON.parse(storedValue));
  let fullValueAt: string;
  let retrieval: string;
  if (ctx.agentId) {
    const key = overflowKey(ctx.toolName, storedValue);
    const namespace = mcpOverflowNamespace(ctx.agentId);
    fullValueAt = `kv://${namespace}/${key}`;
    retrieval = overflowRetrieval(namespace, key, shape);
    const expiresAt = Date.now() + MCP_OVERFLOW_TTL_MS;

    // The public KV write surfaces cap values at 2 MiB, while the SQLite TEXT
    // column and this direct server-side helper have no declared size limit.
    // Expired values are deleted by the 10-minute sweep in
    // src/be/mcp-overflow-sweep.ts, off this request path.
    await upsertKv({
      namespace,
      key,
      value: storedValue,
      valueType: "string",
      expiresAt,
    });
  } else {
    fullValueAt = "unavailable: authenticated agent identity required";
    retrieval = "Retry the tool with an authenticated X-Agent-ID to retain the full value.";
  }

  const truncation: SwarmToolTruncation = {
    truncated: true,
    fullValueAt,
    originalBytes: fullWireBytes,
    limitBytes: MCP_RESULT_WIRE_LIMIT_BYTES,
    retrieval,
    ...(shape.length > 0 ? { shape } : {}),
  };
  const arrayPreservingResult = truncateArraysInPlace(result, truncation);
  if (arrayPreservingResult) return arrayPreservingResult;

  const spilled = (details: string): SwarmToolResult => ({
    ok: result.ok,
    message: result.message,
    details,
    nudge: result.nudge,
    truncation,
  });
  const prose = result.details?.trim() || undefined;
  if (prose) return fillPreviewToBudget(prose, spilled);
  // Data without arrays to shorten: show the head of its JSON rendering as
  // labelled prose. Structured `data` stays omitted, since a cut JSON value
  // there would read as a real (wrong) value.
  const json = result.data ? JSON.stringify(result.data, null, 2) : "";
  if (!json) return spilled("Payload omitted.");
  return fillPreviewToBudget(json, (preview) => spilled(`JSON payload head:\n${preview}`));
};

// omitStructuredDetails saves model context only. Script and extension callers
// read structuredContent as data, so they keep `details` there.
const keepDetailsForCodeCallersMiddleware: FinalizeMiddleware = (result, ctx) =>
  result.omitStructuredDetails &&
  (ctx.callOrigin === "script-sdk" || ctx.callOrigin === "extension")
    ? { ...result, omitStructuredDetails: false }
    : result;

// Ordered and security-sensitive: ctx-control runs only after the result and
// any dynamic nudge have been scrubbed, and before the final wire transform.
const FINALIZE_PIPELINE: FinalizeMiddleware[] = [
  keepDetailsForCodeCallersMiddleware,
  scrubMiddleware,
  nudgeMiddleware,
  ctxControlMiddleware,
];

/**
 * Transform a SwarmToolResult into the wire CallToolResult. Both channels are
 * composed identically and are independently self-sufficient: Codex reads only
 * structuredContent, pi/opencode/claude-managed read only content.text.
 * structuredContent is ALWAYS present (opencode's SDK client throws when a
 * declared outputSchema has no structuredContent).
 */
export async function finalizeSwarmToolResult(
  toolName: string,
  result: SwarmToolResult,
  requestInfo: Pick<RequestInfo, "agentId"> & Partial<Pick<RequestInfo, "callOrigin">> = {
    agentId: undefined,
  },
): Promise<CallToolResult> {
  let r = result;
  if (!r.message?.trim()) {
    console.warn(`[mcp] tool ${toolName} returned an empty message — every tool must summarize`);
    r = {
      ...r,
      message: r.ok
        ? "Tool call succeeded (no message provided)."
        : "Tool call failed (no message provided).",
    };
  }
  for (const middleware of FINALIZE_PIPELINE) {
    r = await middleware(r, {
      toolName,
      agentId: requestInfo.agentId,
      callOrigin: requestInfo.callOrigin ?? "mcp",
    });
  }
  return composeWireResult(r);
}

// Infer the input type from the schema
type InferInput<Args extends undefined | ZodRawShapeCompat | AnySchema> =
  Args extends ZodRawShapeCompat
    ? ShapeOutput<Args>
    : Args extends AnySchema
      ? SchemaOutput<Args>
      : undefined;

// Callback type with requestInfo injected as second parameter.
// Tools return SwarmToolResult (ours) — never a raw MCP CallToolResult.
type ToolCallbackWithInfo<Args extends undefined | ZodRawShapeCompat | AnySchema = undefined> =
  Args extends undefined
    ? (requestInfo: RequestInfo, meta: Meta) => SwarmToolResult | Promise<SwarmToolResult>
    : (
        args: InferInput<Args>,
        requestInfo: RequestInfo,
        meta: Meta,
      ) => SwarmToolResult | Promise<SwarmToolResult>;

type ToolConfig<
  InputArgs extends undefined | ZodRawShapeCompat | AnySchema,
  OutputArgs extends ZodRawShapeCompat | AnySchema,
> = {
  title?: string;
  description?: string;
  inputSchema?: InputArgs;
  outputSchema?: OutputArgs;
  annotations?: ToolAnnotations;
  rbac?: { permission: PermissionVerb } | { ungated: string };
  _meta?: Record<string, unknown>;
};

const preloadedToolsByServer = new WeakMap<McpServer, ReadonlySet<string>>();

/** Configure before registration. The set belongs to one MCP session, never the fleet. */
export function setPreloadedTools(server: McpServer, names: readonly string[]): void {
  preloadedToolsByServer.set(server, new Set(names));
}

type ExtensionDispatcher = typeof import("../extensions/dispatcher");

async function applyPreToolCall(
  name: string,
  args: unknown,
  requestInfo: RequestInfo,
  inputSchema?: AnySchema | ZodRawShapeCompat,
): Promise<{
  args: unknown;
  blocked?: SwarmToolResult;
  dispatcher?: ExtensionDispatcher;
}> {
  if (requestInfo.callOrigin !== "mcp") return { args };

  const dispatcher = await import("../extensions/dispatcher");
  const result = await dispatcher.dispatchPre(
    "pre.tool.call",
    { tool: name, args, requestInfo },
    inputSchema
      ? {
          validateModify: async (data) => {
            const schema = normalizeObjectSchema(inputSchema) ?? inputSchema;
            const parsed = await safeParseAsync(schema as AnySchema, data.args);
            if (parsed.success) return { success: true, data: { args: parsed.data } };

            const message = scrubSecrets(getParseErrorMessage(parsed.error));
            console.warn(
              `[extensions] Ignored invalid arguments from pre.tool.call for ${name}: ${message}`,
            );
            return {
              success: false,
              error: new Error(`Modified arguments for tool "${name}" are invalid: ${message}`),
            };
          },
        }
      : {
          transformModify: ({ extension }) => {
            const message = scrubSecrets(
              `[extensions] Ignored pre.tool.call argument rewrite for tool "${name}" from extension "${extension.name}" because the tool has no input schema`,
            );
            console.warn(message);
            throw new Error(message);
          },
        },
  );

  if (result.action === "block") {
    return {
      args,
      blocked: toolErr(result.reason, {
        details: `Extension "${result.extension.name}" rejected this tool call.`,
      }),
      dispatcher,
    };
  }
  return {
    args: inputSchema && result.action === "modify" ? result.data.args : args,
    dispatcher,
  };
}

/** Tools a session may still call after its task reached a terminal status. */
const TERMINAL_TASK_EXEMPT_TOOLS = new Set(["store-progress"]);

/**
 * Refuse a write from a session whose task already ended. A superseded or
 * cancelled task's harness can keep running until the worker kills it, and its
 * late `slack-reply` / `send-task` calls would act for a task the swarm
 * already moved past. Read-only is the registrar's `readOnlyHint: true`; a
 * tool without that annotation counts as a write. Scripts and extensions are
 * not agent sessions and skip the check.
 */
async function refuseWriteForTerminalTask(
  name: string,
  annotations: ToolAnnotations | undefined,
  requestInfo: RequestInfo,
): Promise<SwarmToolResult | undefined> {
  if (requestInfo.callOrigin !== "mcp" || !requestInfo.sourceTaskId) return undefined;
  if (annotations?.readOnlyHint === true || TERMINAL_TASK_EXEMPT_TOOLS.has(name)) return undefined;
  const status = await getStorage().repos.tasks.findTaskStatus(requestInfo.sourceTaskId);
  if (!status || !isTerminalTaskStatus(status)) return undefined;
  return toolErr(
    `Task ${requestInfo.sourceTaskId} is ${status}, so this session can no longer call ${name}. Stop working on it.`,
    {
      details:
        "Only store-progress and read-only tools still work for a finished task. Any new work belongs to a new task.",
    },
  );
}

function dispatchPostToolCall(
  dispatcher: ExtensionDispatcher | undefined,
  name: string,
  args: unknown,
  outcome: SwarmToolResult,
  requestInfo: RequestInfo,
  durationMs: number,
): void {
  if (!dispatcher) return;
  void dispatcher.dispatchPost("post.tool.call", {
    tool: name,
    args,
    result: outcome,
    requestInfo,
    durationMs,
  });
}

/**
 * Creates a tool registration helper that automatically extracts request info
 * and passes it as the second parameter to the callback.
 *
 * @example
 * const registerTool = createToolRegistrar(server);
 *
 * registerTool(
 *   "my-tool",
 *   { inputSchema: z.object({ name: z.string() }) },
 *   async ({ name }, requestInfo, meta) => {
 *     // requestInfo.sessionId and requestInfo.agentId are available
 *     return { content: [{ type: "text", text: `Hello ${name}` }] };
 *   }
 * );
 */
export const createToolRegistrar = (server: McpServer) => {
  return <
    OutputArgs extends ZodRawShapeCompat | AnySchema,
    InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  >(
    name: string,
    config: ToolConfig<InputArgs, OutputArgs>,
    cb: ToolCallbackWithInfo<InputArgs>,
  ) => {
    const toolConfig = preloadedToolsByServer.get(server)?.has(name)
      ? { ...config, _meta: { ...config._meta, "anthropic/alwaysLoad": true } }
      : config;
    // When inputSchema is undefined, the MCP SDK calls handler(extra) with a single arg.
    // When inputSchema is defined, it calls handler(args, extra) with two args.
    if (config.inputSchema === undefined) {
      const handler = async (meta: Meta) => {
        const requestInfo = getRequestInfo(meta);
        return withSpan(
          "mcp.tool",
          async (span) => {
            const pre = await applyPreToolCall(name, {}, requestInfo);
            let durationMs = 0;
            let outcome =
              pre.blocked ??
              (await refuseWriteForTerminalTask(name, config.annotations, requestInfo));
            if (!outcome) {
              const startedAt = Date.now();
              try {
                outcome = await (
                  cb as (
                    requestInfo: RequestInfo,
                    meta: Meta,
                  ) => SwarmToolResult | Promise<SwarmToolResult>
                )(requestInfo, meta);
              } finally {
                durationMs = Date.now() - startedAt;
              }
            }
            const result = await finalizeSwarmToolResult(name, outcome, requestInfo);
            dispatchPostToolCall(pre.dispatcher, name, {}, outcome, requestInfo, durationMs);
            span.setAttributes(toolResultAttributes(name, result));
            return result;
          },
          toolRequestAttributes(name, requestInfo, meta),
        );
      };
      // Name the entry point for the event-loop stall line.
      return server.registerTool(
        name,
        toolConfig,
        bindLoopPath(`mcp.tool ${name}`, handler) as Parameters<typeof server.registerTool>[2],
      );
    }

    const handler = async (args: InferInput<InputArgs>, meta: Meta) => {
      const requestInfo = getRequestInfo(meta);
      return withSpan(
        // Span name carries the tool: a static `mcp.tool` is unreadable in a
        // trace tree. Cardinality is bounded — tool names are a fixed enum.
        `mcp.tool ${name}`,
        async (span) => {
          const pre = await applyPreToolCall(name, args, requestInfo, config.inputSchema);
          const effectiveArgs = pre.args as InferInput<InputArgs>;
          let durationMs = 0;
          let outcome =
            pre.blocked ??
            (await refuseWriteForTerminalTask(name, config.annotations, requestInfo));
          if (!outcome) {
            const startedAt = Date.now();
            try {
              outcome = await (
                cb as (
                  args: InferInput<InputArgs>,
                  requestInfo: RequestInfo,
                  meta: Meta,
                ) => SwarmToolResult | Promise<SwarmToolResult>
              )(effectiveArgs, requestInfo, meta);
            } finally {
              durationMs = Date.now() - startedAt;
            }
          }
          await recordToolLinks(name, effectiveArgs, outcome, requestInfo);
          const result = await finalizeSwarmToolResult(name, outcome, requestInfo);
          dispatchPostToolCall(
            pre.dispatcher,
            name,
            effectiveArgs,
            outcome,
            requestInfo,
            durationMs,
          );
          span.setAttributes(toolResultAttributes(name, result));
          return result;
        },
        toolRequestAttributes(name, requestInfo, meta, args),
      );
    };
    return server.registerTool(
      name,
      toolConfig,
      bindLoopPath(`mcp.tool ${name}`, handler) as Parameters<typeof server.registerTool>[2],
    );
  };
};
