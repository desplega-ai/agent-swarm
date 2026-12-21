import {
  EXTENSION_ACTIVE_RUNS,
  EXTENSION_MEMORY_CONTENT_MAX_BYTES,
  extensionMemoryOwner,
  isGrantableRuntimeOperation,
  TooManyScriptRunsError,
} from "@desplega/extensions/runtime-operations";
import { recordInlineScriptRun } from "@/be/db";
import {
  countActiveExtensionStartedRuns,
  getWorkflowRunPrincipalRow,
  getWorkflowRunSummary,
} from "@/be/db/workflow-runs";
import { isKeyUnderRoot, LEARNINGS_ROOT, LONGTERM_ROOT } from "@/be/memory/key-paths";
import { getScript } from "@/be/scripts/db";
import { runScriptAsExtensionWithRunCredential } from "@/be/scripts/run-credential";
import { getStorage } from "@/be/storage";
import { ownScriptBinding } from "@/extensions/managed-run";
import { extensionActorId, principalAssetOwner } from "@/extensions/principal";
import { getChatInstance } from "@/integrations/chat-sdk/runtime";
import { can } from "@/rbac";
import type { ExtensionPrincipal } from "@/rbac/types";
import {
  externalChannelToolError,
  getChannelBlockReason,
  type SlackChannelInfoClient,
} from "@/slack/external-channel";
import type { AgentMemory } from "@/types";
import { getCurrentRunProvenance } from "@/utils/request-auth-context";
import { scrubObjectWithSweep, scrubSecrets } from "@/utils/secret-scrubber";
import { resolveWorkflowRunPrincipal } from "@/workflows/run-principal";
import { scriptsApiToolResult } from "./script-common";
import { type SwarmToolResult, toolErr } from "./utils";

/**
 * The scope of a principal-mode extension in the workflow and script tools: the assets that its
 * own package manages (`extension_assets` state `managed`). A run of such a workflow or script
 * acts as the extension, never as an agent, the Lead or the operator key (src/extensions/
 * principal.ts). The refusal is the same whether the asset exists or not.
 */

export function outOfScope(kind: string, id: string): SwarmToolResult {
  return toolErr(`Forbidden: ${kind} "${id}" is not one that this extension manages.`, {
    data: { code: "forbidden" },
  });
}

/**
 * The refusal of a call that starts a run (`trigger-workflow`, `retry-workflow-run`) from inside a
 * script run of the extension, or null from a hook. A run never starts another run, so a package
 * workflow cannot start itself in a loop. Its hooks share the creating-call count instead.
 */
export function extensionRunRefusal(): SwarmToolResult | null {
  return getCurrentRunProvenance()
    ? toolErr("Forbidden: an extension starts or retries a workflow run only from a hook.", {
        data: { code: "forbidden" },
      })
    : null;
}

/** The last admission of each installation in this process: the next one waits for it. */
const admissions = new Map<string, Promise<void>>();

/**
 * Admission of one run that the extension starts or retries, or null at EXTENSION_ACTIVE_RUNS runs
 * in progress (running or waiting, any version). Admissions of one installation are serialized in
 * this process, from the count until the caller calls the returned release: call it once the run
 * row is committed (`onRunCommitted`, `onReset`), and again when the call ends. So one process
 * never admits more than the limit. Several API processes each serialize only their own.
 */
export async function reserveExtensionRun(
  extension: ExtensionPrincipal,
): Promise<(() => void) | null> {
  const id = extension.extensionId;
  const previous = admissions.get(id) ?? Promise.resolve();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const mine = previous.then(() => gate);
  admissions.set(id, mine);
  await previous;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    open();
    if (admissions.get(id) === mine) admissions.delete(id);
  };
  try {
    if ((await countActiveExtensionStartedRuns(id)) < EXTENSION_ACTIVE_RUNS) return release;
  } catch (error) {
    release();
    throw error;
  }
  release();
  return null;
}

export function tooManyActiveRuns(): SwarmToolResult {
  return toolErr(
    `Too many runs: an extension may have at most ${EXTENSION_ACTIVE_RUNS} workflow runs that it started or retried in progress (running or waiting) at once. Wait for one to end, or ask an operator to cancel one.`,
    { data: { code: "too_many_runs" } },
  );
}

/** True when the extension's package manages the live workflow, script or app. */
export async function extensionManages(
  extension: ExtensionPrincipal,
  kind: "workflow" | "script" | "app",
  assetId: string,
): Promise<boolean> {
  return (await principalAssetOwner(kind, assetId))?.extensionId === extension.extensionId;
}

/** The principal-mode extension whose package currently manages `appId`, or null. */
export async function appOwnerExtensionId(appId: string): Promise<string | null> {
  return (await principalAssetOwner("app", appId))?.extensionId ?? null;
}

async function managedAssetIds(
  extension: ExtensionPrincipal,
  kind: "workflow" | "app",
): Promise<Set<string>> {
  const rows = await getStorage().repos.extensions.listAssets(extension.extensionId);
  return new Set(
    rows.filter((row) => row.kind === kind && row.state === "managed").map((r) => r.assetId),
  );
}

/** The IDs of the workflows that the extension's package manages. */
export async function managedWorkflowIds(extension: ExtensionPrincipal): Promise<Set<string>> {
  return managedAssetIds(extension, "workflow");
}

/** The IDs of the apps that the extension's package manages. */
export async function managedAppIds(extension: ExtensionPrincipal): Promise<Set<string>> {
  return managedAssetIds(extension, "app");
}

/**
 * A run of a workflow that the extension manages, whose stored principal is that extension. A run
 * that a person, a schedule, a webhook or the extension starts on such a workflow pins the
 * package's extension (`decideWorkflowRunPrincipal`). With `startedByIt`, only a run that the
 * running version itself started and that acts as that version: a retry never takes over the run
 * of a person, and never runs the steps of an older version.
 */
export async function extensionOwnsRun(
  extension: ExtensionPrincipal,
  runId: string,
  startedByIt = false,
): Promise<boolean> {
  const run = await getWorkflowRunSummary(runId);
  if (!run || !(await extensionManages(extension, "workflow", run.workflowId))) return false;
  const principal = await resolveWorkflowRunPrincipal(null, runId);
  if (principal.ok !== "extension" || principal.extensionId !== extension.extensionId) return false;
  if (!startedByIt) return true;
  const row = await getWorkflowRunPrincipalRow(runId);
  return (
    principal.version === extension.version &&
    row?.triggeredByAgentId === extensionActorId(extension)
  );
}

type ScriptRunArgs = {
  name?: string;
  source?: string;
  object?: unknown;
  args?: unknown;
  scope?: string;
  fsMode?: string;
  executor?: string | null;
  idempotencyKey?: string;
};

/**
 * `script-run` for an extension: only a script of its own package, by name, unchanged since
 * install, and only from a hook (a run never starts another run, so runs never nest). The run
 * acts as the extension with the grants of its active version, and records it as the actor.
 */
export async function runOwnScript(
  extension: ExtensionPrincipal,
  input: ScriptRunArgs,
  successDetails: (data: unknown) => string | undefined,
): Promise<SwarmToolResult> {
  const refused = Object.entries({
    source: input.source,
    object: input.object,
    executor: input.executor ?? undefined,
    idempotencyKey: input.idempotencyKey,
    scope: input.scope === "global" ? undefined : input.scope,
    fsMode: input.fsMode === "none" ? undefined : input.fsMode,
  }).filter(([, value]) => value !== undefined);
  if (!input.name || refused.length > 0 || getCurrentRunProvenance()) {
    return toolErr(
      "Forbidden: an extension runs only a global script of its own package, by name, from a hook" +
        (refused.length > 0 ? `, without ${refused.map(([field]) => field).join(", ")}.` : "."),
      { data: { code: "forbidden" } },
    );
  }
  const script = await getScript({ name: input.name, scope: "global" });
  if (!script) return outOfScope("script", input.name);
  let verified: Awaited<ReturnType<typeof ownScriptBinding>>;
  try {
    verified = await ownScriptBinding(extension.extensionId, script);
  } catch (error) {
    return toolErr(`Forbidden: ${error instanceof Error ? error.message : String(error)}`, {
      data: { code: "forbidden" },
    });
  }
  // Only the source the check verified runs: a write in between stored another version.
  if (verified.scriptContentHash !== script.contentHash) {
    return toolErr(`script "${script.name}" changed while the run started. Run it again.`);
  }

  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  let output: Awaited<ReturnType<typeof runScriptAsExtensionWithRunCredential>>;
  try {
    // Each run is a process: a hook that does not wait for its runs cannot pile them up. A hook
    // never waits for a run slot: the call is refused while the extension has none free.
    output = await runScriptAsExtensionWithRunCredential(
      { source: script.source, args: input.args, fsMode: "none", executor: script.executor },
      verified.binding,
      { sourceScriptRunId: runId },
      "inline",
    );
  } catch (error) {
    if (!(error instanceof TooManyScriptRunsError)) throw error;
    return toolErr(error.message, { data: { code: error.code } });
  }
  const ok = output.exitCode === 0 && !output.error && !output.runtimeError;
  // Observability only: a failed write never changes the answer.
  await recordInlineScriptRun({
    id: runId,
    agentId: extensionActorId(verified.binding),
    scriptName: script.name,
    source: `// Run of '${script.name}' v${script.version} (global, contentHash ${script.contentHash}) by its extension.\n`,
    args: scrubObjectWithSweep(input.args ?? null),
    status: ok ? "completed" : "failed",
    output: scrubObjectWithSweep(output.result),
    error: ok ? undefined : scrubSecrets(output.error || output.stderr || "script failed"),
    startedAt,
    finishedAt: new Date().toISOString(),
  }).catch(() => {});
  const body = scrubObjectWithSweep({
    runId,
    result: output.result,
    truncated: output.truncated,
    durationMs: output.durationMs,
    stdout: output.stdout,
    stderr: output.stderr,
    exitCode: output.exitCode,
    error: output.error,
    runtimeError: output.runtimeError,
  });
  return scriptsApiToolResult(
    body,
    { ok: true, status: 200 },
    { successMessage: () => "Script run completed.", successDetails },
  );
}

/** True when `extension` holds a grant for `operation` and that operation is grantable. */
export function extensionHasOperation(extension: ExtensionPrincipal, operation: string): boolean {
  return isGrantableRuntimeOperation(operation) && extension.operations.includes(operation);
}

/**
 * Resolve the effective `memory-search` scope for a principal-mode extension.
 * An omitted scope defaults to what the extension is granted. An explicit scope outside its
 * grants is refused with `code: "forbidden"`.
 */
export function extensionMemorySearchScope(
  extension: ExtensionPrincipal,
  requestedScope: "agent" | "swarm" | "all" | undefined,
): { ok: true; scope: "agent" | "swarm" | "all" } | { ok: false; error: SwarmToolResult } {
  const own = extensionHasOperation(extension, "memory-search");
  const swarm = extensionHasOperation(extension, "memory-read-swarm");
  const deny = (operation: string, label: string) => {
    can({
      principal: extension,
      verb: "extension.runtime",
      resource: { kind: "extension-operation", operation },
      source: "mcp",
    });
    return {
      ok: false as const,
      error: toolErr(`Forbidden: reading ${label} requires the "${operation}" runtime grant.`, {
        data: { code: "forbidden" },
      }),
    };
  };
  if (requestedScope === undefined) {
    if (own && swarm) return { ok: true, scope: "all" };
    if (own) return { ok: true, scope: "agent" };
    if (swarm) return { ok: true, scope: "swarm" };
    return deny("memory-search", "extension memories");
  }
  if (requestedScope === "agent") {
    return own ? { ok: true, scope: "agent" } : deny("memory-search", "extension memories");
  }
  if (requestedScope === "swarm") {
    return swarm
      ? { ok: true, scope: "swarm" }
      : deny("memory-read-swarm", "shared swarm memories");
  }
  if (!own) return deny("memory-search", "extension memories");
  if (!swarm) return deny("memory-read-swarm", "shared swarm memories");
  return { ok: true, scope: "all" };
}

/**
 * True when `extension` may read `memory` through `memory-get`.
 * Own memories (`scope: "agent"` and `agentId === extension:<id>`) need `"memory-get"`.
 * Shared swarm memories (`scope: "swarm"`) need `"memory-read-swarm"`.
 * Private memories of any agent or other extension are never readable.
 */
export function extensionCanReadMemory(
  extension: ExtensionPrincipal,
  memory: Pick<AgentMemory, "scope" | "agentId">,
): boolean {
  if (memory.scope === "agent" && memory.agentId === extensionMemoryOwner(extension.extensionId)) {
    return extensionHasOperation(extension, "memory-get");
  }
  if (memory.scope === "swarm") {
    return extensionHasOperation(extension, "memory-read-swarm");
  }
  return false;
}

/**
 * Refuse memory keys or names under `/longterm` or `/learnings` for an extension: automated
 * curation and dreaming pipelines read those prefixes across scopes.
 */
export function extensionForbiddenMemoryKey(
  key: string | null | undefined,
  name?: string | null,
): SwarmToolResult | null {
  const blocked = [key, name].find(
    (value) =>
      !!value && (isKeyUnderRoot(value, LONGTERM_ROOT) || isKeyUnderRoot(value, LEARNINGS_ROOT)),
  );
  if (!blocked) return null;
  return toolErr(
    `Forbidden: an extension cannot write memories under ${LONGTERM_ROOT} or ${LEARNINGS_ROOT}.`,
    { data: { code: "forbidden" } },
  );
}

/**
 * Refuse memory content larger than EXTENSION_MEMORY_CONTENT_MAX_BYTES (16 KB) for an extension,
 * bounding chunk count and background embedding calls.
 */
export function extensionMemoryContentTooLarge(content: string): SwarmToolResult | null {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes <= EXTENSION_MEMORY_CONTENT_MAX_BYTES) return null;
  return toolErr(
    `Forbidden: extension memory content is ${bytes} bytes, above the ${EXTENSION_MEMORY_CONTENT_MAX_BYTES}-byte (16 KB) limit.`,
    { data: { code: "forbidden" } },
  );
}

const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]+$/;
const DISCORD_TARGET_RE = /^discord:(\d+):(\d+)(?::(\d+))?$/;
const TEAMS_CHANNEL_BASE_RE = /^19:[^@/\s;?&#]+@thread\.tacv2$/;
const TEAMS_MESSAGE_ID_RE = /^messageid=\d+$/;
const DISCORD_DM_CHANNEL_TYPES = new Set([1, 3]); // ChannelType.DM = 1, ChannelType.GroupDM = 3
const TELEGRAM_NON_DM_CHAT_TYPES = new Set(["group", "supergroup", "channel"]);

export type SlackConversationFlags = {
  is_im?: boolean;
  is_mpim?: boolean;
  is_channel?: boolean;
  is_group?: boolean;
  is_ext_shared?: boolean;
  is_pending_ext_shared?: boolean;
};

/**
 * Fast-fail refusal for Slack direct messages (user IDs U.../W... and DM channels D...) and
 * malformed targets on new channel-only tools (`slack-start-thread`). Must be followed by
 * `extensionSlackChannelLookupRefusal` because group DMs (mpim) also use G... or C... IDs.
 */
export function extensionSlackChannelRefusal(channelId: string): SwarmToolResult | null {
  if (SLACK_CHANNEL_ID.test(channelId)) return null;
  return toolErr(
    "Forbidden: an extension can start a thread only in a Slack channel (C... or G...), never a direct message.",
    { data: { code: "forbidden" } },
  );
}

/** Verify Slack `conversations.info` channel metadata is a non-DM channel (fail closed). */
export function extensionSlackConversationRefusal(
  channelId: string,
  channel: SlackConversationFlags | undefined,
): SwarmToolResult | null {
  if (!channel) {
    return toolErr(`Forbidden: could not verify that Slack target "${channelId}" is a channel.`, {
      data: { code: "forbidden" },
    });
  }
  if (channel.is_im === true || channel.is_mpim === true) {
    return toolErr(
      "Forbidden: an extension can post only to a Slack channel, never a direct message or group direct message.",
      { data: { code: "forbidden" } },
    );
  }
  const hasChannelSignal =
    channel.is_im === false ||
    channel.is_mpim === false ||
    channel.is_channel === true ||
    channel.is_group === true;
  if (!hasChannelSignal) {
    return toolErr(`Forbidden: could not verify that Slack target "${channelId}" is a channel.`, {
      data: { code: "forbidden" },
    });
  }
  return null;
}

/**
 * Look up a Slack conversation via `conversations.info` and refuse DMs (`is_im`), group DMs
 * (`is_mpim`), and failed lookups (fail closed).
 */
export async function extensionSlackChannelLookupRefusal(
  client: SlackChannelInfoClient,
  channelId: string,
): Promise<SwarmToolResult | null> {
  try {
    const resp = await client.conversations.info({ channel: channelId });
    if (resp.ok === false) {
      return toolErr(`Forbidden: could not verify that Slack target "${channelId}" is a channel.`, {
        data: { code: "forbidden" },
      });
    }
    return extensionSlackConversationRefusal(
      channelId,
      resp.channel as SlackConversationFlags | undefined,
    );
  } catch {
    return toolErr(`Forbidden: could not verify that Slack target "${channelId}" is a channel.`, {
      data: { code: "forbidden" },
    });
  }
}

/** Fixed sender prefix for chat tools that lack a native per-message username field. */
export function extensionChatSenderPrefix(extension: Pick<ExtensionPrincipal, "name">): string {
  return `[Extension: ${extension.name}]`;
}

/**
 * Static fast-fail check for Chat SDK targets that name a direct message, group chat, or
 * unsupported adapter. For Slack, Discord, and Telegram, follow with `verifyExtensionChatTarget`
 * so the platform API authoritatively proves the target is not a DM.
 */
export function extensionChatTargetRefusal(
  adapter: string,
  target: string,
): SwarmToolResult | null {
  const refuse = (reason: string) =>
    toolErr(`Forbidden: ${reason}`, { data: { code: "forbidden" } });
  if (adapter === "slack") {
    return /^slack:[CG][A-Z0-9]+(?::[^:]+)?$/.test(target)
      ? null
      : refuse(
          "an extension can post only to a Slack channel (slack:C... or slack:G...), not a direct message.",
        );
  }
  if (adapter === "telegram") {
    return /^telegram:-\d+(?::[1-9]\d*)?$/.test(target)
      ? null
      : refuse(
          "an extension can post only to a Telegram group or topic (negative chat ID), not a direct message.",
        );
  }
  if (adapter === "discord") {
    return DISCORD_TARGET_RE.test(target)
      ? null
      : refuse(
          "an extension can post only to a Discord server channel or thread, not a direct message.",
        );
  }
  if (adapter === "teams") {
    const parts = target.split(":");
    if (parts.length !== 3 && parts.length !== 4) {
      return refuse("the Teams target ID is malformed.");
    }
    // Never trust a caller-supplied `:channel` suffix: reject personal/groupChat explicitly and
    // require the base conversation ID itself to end in `@thread.tacv2` (team channel).
    if (parts[3] !== undefined && parts[3] !== "channel") {
      return refuse(
        "an extension can post only to a Teams team channel, not a direct message or group chat.",
      );
    }
    const conversation = Buffer.from(parts[1] ?? "", "base64url").toString("utf-8");
    const [baseConversationId, ...params] = conversation.split(";");
    const validChannel =
      baseConversationId !== undefined &&
      TEAMS_CHANNEL_BASE_RE.test(baseConversationId) &&
      params.every((param) => TEAMS_MESSAGE_ID_RE.test(param));
    return validChannel
      ? null
      : refuse(
          "an extension can post only to a Teams team channel (@thread.tacv2), not a direct message or group chat.",
        );
  }
  return refuse(
    `an extension cannot post to the "${adapter}" adapter through chat-post because direct messages cannot be distinguished from channels.`,
  );
}

type DiscordChannelMeta = {
  isDM?: boolean;
  metadata?: {
    channelType?: number;
    raw?: { type?: number; guild_id?: string; parent_id?: string };
  };
};

/**
 * Authoritatively verify a Chat SDK target for an extension caller:
 * - Static refusal first for malformed IDs, obvious DMs, Teams non-`@thread.tacv2` IDs, and
 *   unsupported adapters (Rocket.Chat).
 * - Slack: `fetchThread` (`conversations.info`) refuses `is_im`/`is_mpim`, fails closed on lookup
 *   error, and applies `getChannelBlockReason` for `SLACK_BLOCK_EXTERNAL_CHANNELS`.
 * - Discord: `fetchChannelInfo` (`GET /channels/{id}`) verifies the channel (and thread, if given)
 *   is not DM/GroupDM and its `guild_id` matches the supplied guild segment; fails closed.
 * - Telegram: `fetchThread` (`getChat`) verifies `chat.type` is group/supergroup/channel; fails
 *   closed.
 */
export async function verifyExtensionChatTarget(
  adapter: string,
  target: string,
): Promise<SwarmToolResult | null> {
  const staticRefusal = extensionChatTargetRefusal(adapter, target);
  if (staticRefusal) return staticRefusal;
  if (adapter === "teams") return null;

  const refuse = (reason: string) =>
    toolErr(`Forbidden: ${reason}`, { data: { code: "forbidden" } });
  const chat = getChatInstance(adapter);
  const adapterInstance = chat?.getAdapter(adapter);
  if (!adapterInstance) {
    return refuse(
      `cannot verify ${adapter} target "${target}" because the ${adapter} adapter is not running.`,
    );
  }

  if (adapter === "slack") {
    const rawChannelId = target.split(":")[1] ?? "";
    let channel: SlackConversationFlags | undefined;
    try {
      const info = await adapterInstance.fetchThread(target);
      channel = (info.metadata as { channel?: SlackConversationFlags } | undefined)?.channel;
    } catch {
      return refuse(`could not verify that Slack target "${target}" is a channel.`);
    }
    const convRefusal = extensionSlackConversationRefusal(rawChannelId, channel);
    if (convRefusal) return convRefusal;
    const isExternalFlag =
      channel?.is_ext_shared === true || channel?.is_pending_ext_shared === true ? true : undefined;
    const shimClient: SlackChannelInfoClient = {
      conversations: {
        info: async () => ({ ok: true, channel }),
      },
    };
    const blockReason = await getChannelBlockReason(shimClient, rawChannelId, isExternalFlag);
    if (blockReason) {
      return toolErr(externalChannelToolError(rawChannelId, blockReason), {
        data: { code: "forbidden" },
      });
    }
    return null;
  }

  if (adapter === "discord") {
    const match = DISCORD_TARGET_RE.exec(target);
    if (!match?.[1] || !match[2]) {
      return refuse("the Discord target ID is malformed.");
    }
    const [, guildId, channelId, threadId] = match;
    if (typeof adapterInstance.fetchChannelInfo !== "function") {
      return refuse("cannot verify Discord channel metadata with the running adapter.");
    }
    const verifyDiscordChannel = async (
      discordId: string,
      expectedParentId?: string,
    ): Promise<SwarmToolResult | null> => {
      let info: DiscordChannelMeta;
      try {
        info = (await adapterInstance.fetchChannelInfo!(
          `discord:${guildId}:${discordId}`,
        )) as DiscordChannelMeta;
      } catch {
        return refuse(`could not verify Discord channel "${discordId}" with Discord.`);
      }
      const raw = info.metadata?.raw;
      const channelType = raw?.type ?? info.metadata?.channelType;
      if (
        !raw ||
        info.isDM === true ||
        (typeof channelType === "number" && DISCORD_DM_CHANNEL_TYPES.has(channelType)) ||
        typeof raw.guild_id !== "string" ||
        raw.guild_id !== guildId
      ) {
        return refuse(
          "an extension can post only to a Discord server channel or thread matching its guild, never a direct message.",
        );
      }
      if (expectedParentId !== undefined && raw.parent_id !== expectedParentId) {
        return refuse(
          `Discord thread "${discordId}" does not belong to channel "${expectedParentId}".`,
        );
      }
      return null;
    };
    const channelRefusal = await verifyDiscordChannel(channelId);
    if (channelRefusal) return channelRefusal;
    if (threadId) {
      const threadRefusal = await verifyDiscordChannel(threadId, channelId);
      if (threadRefusal) return threadRefusal;
    }
    return null;
  }

  if (adapter === "telegram") {
    try {
      const info = await adapterInstance.fetchThread(target);
      const chatType = (info.metadata as { chat?: { type?: string } } | undefined)?.chat?.type;
      if (info.isDM === true || !chatType || !TELEGRAM_NON_DM_CHAT_TYPES.has(chatType)) {
        return refuse(
          "an extension can post only to a Telegram group, supergroup, or channel, never a direct message.",
        );
      }
      return null;
    } catch {
      return refuse(`could not verify Telegram chat "${target}" with Telegram.`);
    }
  }

  return refuse(`adapter "${adapter}" is not allowed for extension chat-post.`);
}

/** Approval request title prefixed with the extension name so humans see who asked. */
export function extensionApprovalTitle(
  extension: Pick<ExtensionPrincipal, "name">,
  title: string,
): string {
  const prefix = `${extensionChatSenderPrefix(extension)} `;
  return title.startsWith(prefix) ? title : `${prefix}${title}`;
}
