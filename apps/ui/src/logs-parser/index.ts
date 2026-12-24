import {
  normalizeAcp,
  normalizeAnthropic,
  normalizeAntigravity,
  normalizeClaudeManaged,
  normalizeCodex,
  normalizeCursor,
  normalizeDsh,
  normalizeOpencode,
} from "./adapters";
import {
  decodeRecords,
  isRecord,
  orderDecodedRecords,
  pairItems,
  resultBlockText,
  resultPayloadText,
} from "./helpers";
import type {
  ContentBlock,
  NormalizedItem,
  ParsedMessage,
  ProviderMetaBlock,
  SessionLogRecord,
  TranscriptParseResult,
} from "./types";

export type { CallUsageTotals } from "./call-usage";
export { cacheHitRatio, sumCallUsage, sumItemCallUsage } from "./call-usage";
export { pairItems, resultPayloadText, unwrapResult } from "./helpers";
export type { SubagentRun, SubagentRunStatus } from "./subagent-lifecycle";
export { extractSubagentRuns } from "./subagent-lifecycle";
export type {
  CallUsage,
  ContentBlock,
  NormalizedItem,
  PairingSummary,
  ParsedMessage,
  ProviderMetaBlock,
  SessionLogRecord,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  TranscriptParseResult,
} from "./types";

type Adapter = (ordered: ReturnType<typeof orderDecodedRecords>) => NormalizedItem[];

const ADAPTERS: Record<string, Adapter> = {
  acp: normalizeAcp,
  claude: normalizeAnthropic,
  "claude-managed": normalizeClaudeManaged,
  pi: normalizeAnthropic,
  codex: normalizeCodex,
  opencode: normalizeOpencode,
  dsh: normalizeDsh,
  // Amp's `--stream-json` is Claude Code-compatible: assistant, user, system and result events.
  amp: normalizeAnthropic,
  cursor: normalizeCursor,
  // An API key runs the Grok CLI over ACP. A Grok Build plan runs on Cursor's SDK, whose
  // messages carry a run id.
  grok: (ordered) =>
    ordered.some(({ event }) => isRecord(event) && (event.type === "model" || "run_id" in event))
      ? normalizeCursor(ordered)
      : normalizeAcp(ordered),
  // fx runs on the ACP client (`fx acp`), so its session logs are ACP updates.
  fx: normalizeAcp,
  // Antigravity runs native `agy --output-format stream-json`.
  antigravity: normalizeAntigravity,
  // Vibe runs on the ACP client (`vibe-acp`), so its session logs are ACP updates.
  vibe: normalizeAcp,
};

export function normalizeSessionLogs(logs: SessionLogRecord[]): TranscriptParseResult {
  const decoded = decodeRecords(logs);
  const ordered = orderDecodedRecords(decoded);
  const gate = {
    total: decoded.length,
    ok: decoded.filter((d) => !d.parseError).length,
    bad: decoded.filter((d) => d.parseError).length,
    passed: decoded.every((d) => !d.parseError),
  };
  const cli = chooseCli(ordered);
  const adapter = ADAPTERS[cli] ?? sniffAdapter(ordered) ?? normalizeAnthropic;
  const items = adapter(ordered);
  return { gate, ordered, items, pairing: pairItems(items) };
}

export function parseSessionLogs(logs: SessionLogRecord[]): ParsedMessage[] {
  return itemsToParsedMessages(normalizeSessionLogs(logs).items);
}

export function itemsToParsedMessages(items: NormalizedItem[]): ParsedMessage[] {
  const messages: ParsedMessage[] = [];

  for (const item of items) {
    const block = itemToBlock(item);
    if (!block) continue;
    const role = item.role ?? (item.kind === "lifecycle" ? "system" : "assistant");
    const last = messages[messages.length - 1];
    if (last && last.id === item.recId && last.role === role) {
      last.content.push(block);
      continue;
    }
    messages.push({
      id: item.recId,
      role,
      content: [block],
      iteration: item.iteration,
      timestamp: item.createdAt,
      ...(item.parentToolUseId ? { parentToolUseId: item.parentToolUseId } : {}),
    });
  }

  return messages;
}

function itemToBlock(item: NormalizedItem): ContentBlock | null {
  switch (item.kind) {
    case "text": {
      return item.progress
        ? { type: "text", text: item.text ?? "", progress: true }
        : { type: "text", text: item.text ?? "" };
    }
    case "reasoning": {
      return { type: "thinking", thinking: item.text ?? "" };
    }
    case "tool_call": {
      if (!item.tool) return null;
      return {
        type: "tool_use",
        id: item.tool.id,
        name: item.tool.name,
        input: item.tool.input,
      };
    }
    case "tool_result": {
      if (!item.result) return null;
      return {
        type: "tool_result",
        tool_use_id: item.result.id,
        content: resultPayloadText(item.result.payload),
        isError: item.result.isError,
      };
    }
    case "file_change": {
      return metaBlock(item, "file_change", { diff: item.diff });
    }
    case "result": {
      return metaBlock(item, "result", asDataRecord(item.meta));
    }
    case "lifecycle": {
      return lifecycleBlock(item);
    }
    case "call_usage": {
      if (!item.usage) return null;
      return metaBlock(item, "helper", { helperType: "call_usage", usage: item.usage });
    }
    case "parse_error": {
      return metaBlock(item, "parse_error", { raw: item.raw });
    }
    case "unknown": {
      return metaBlock(item, "unknown", {
        ...unknownEventData(item.raw),
        status: item.status,
        durationMs: item.durationMs,
      });
    }
  }
}

function lifecycleBlock(item: NormalizedItem): ProviderMetaBlock {
  const providerBlock = providerMetaBlock(item);
  if (providerBlock) return providerBlock;

  const data = asDataRecord(item.meta);
  if (data.type === "rate_limit_event") {
    return metaBlock(item, "internal", { internalType: "rate_limit", ...data });
  }
  if (
    data.type === "system" &&
    typeof data.subtype === "string" &&
    data.subtype.startsWith("hook_")
  ) {
    return metaBlock(item, "internal", { internalType: "hook", ...data });
  }
  if (data.type === "system" && data.subtype === "thinking_tokens") {
    return metaBlock(item, "helper", { helperType: "thinking_tokens", ...data });
  }
  if (data.type === "context_usage") {
    return metaBlock(item, "helper", { helperType: "context_usage", ...data });
  }
  if (data.type === "turn.completed") {
    return metaBlock(item, "helper", { helperType: "turn_usage", ...data });
  }
  if (data.type === "tool_progress") {
    return metaBlock(item, "helper", {
      ...data,
      helperType: "tool_progress",
      toolName: data.tool_name,
      parentToolUseId: data.parent_tool_use_id ?? data.tool_use_id,
      elapsedSeconds: data.elapsed_time_seconds,
    });
  }
  if (
    data.type === "thread.started" ||
    data.type === "turn.started" ||
    data.type === "turn.failed" ||
    data.type === "session_init" ||
    (typeof data.type === "string" &&
      (data.type.startsWith("session.") ||
        data.type.startsWith("file.watcher.") ||
        data.type === "message.updated"))
  ) {
    return metaBlock(item, "internal", { internalType: "runtime", ...data });
  }
  return metaBlock(item, "lifecycle", data);
}

function providerMetaBlock(item: NormalizedItem): ProviderMetaBlock | null {
  if (!isRecord(item.meta) || !isRecord(item.meta.provider_meta)) return null;
  const { kind, provider, ...data } = item.meta.provider_meta;
  if (kind !== "status" && kind !== "structured_output") return null;
  return {
    type: "provider_meta",
    kind,
    provider: typeof provider === "string" ? provider : item.cli,
    data,
  };
}

function metaBlock(
  item: NormalizedItem,
  kind: ProviderMetaBlock["kind"],
  data: Record<string, unknown>,
): ProviderMetaBlock {
  return {
    type: "provider_meta",
    kind,
    provider: item.cli,
    data,
  };
}

function asDataRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  return { value };
}

function unknownEventData(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return { type: "untyped event", raw };
  const eventType = typeof raw.type === "string" ? raw.type : undefined;
  const nested = isRecord(raw.item) ? raw.item : undefined;
  const rawItemType = typeof nested?.type === "string" ? nested.type : undefined;
  // Codex marks item shapes it doesn't recognize as type "unknown" but keeps the
  // real name in originalType (and the payload in value) — surface that instead
  // of the literal "unknown" label.
  const originalType =
    rawItemType === "unknown" && typeof nested?.originalType === "string"
      ? nested.originalType
      : undefined;
  const itemType = originalType ?? rawItemType;
  const type =
    eventType && itemType
      ? `${eventType} · ${itemType}`
      : (eventType ?? itemType ?? "untyped event");
  const detail = originalType
    ? summarizeCodexUnknownItem(originalType, isRecord(nested?.value) ? nested.value : undefined)
    : undefined;
  return { type, eventType, itemType, detail, raw };
}

function summarizeCodexUnknownItem(
  originalType: string,
  value: Record<string, unknown> | undefined,
): string | undefined {
  if (!value) return undefined;
  switch (originalType) {
    case "userMessage": {
      return resultBlockText(value.content) || undefined;
    }
    case "sleep": {
      const ms = typeof value.durationMs === "number" ? value.durationMs : undefined;
      return ms === undefined ? undefined : `sleep ${Math.round(ms / 1000)}s`;
    }
    case "imageView": {
      const path = typeof value.path === "string" ? value.path : undefined;
      return path ? path.split("/").pop() : undefined;
    }
    case "subAgentActivity": {
      const kind = typeof value.kind === "string" ? value.kind : undefined;
      const agentPath = typeof value.agentPath === "string" ? value.agentPath : undefined;
      return [kind, agentPath].filter(Boolean).join(" · ") || undefined;
    }
    case "collabAgentToolCall": {
      const tool = typeof value.tool === "string" ? value.tool : undefined;
      const status = typeof value.status === "string" ? value.status : undefined;
      return [tool, status].filter(Boolean).join(" · ") || undefined;
    }
    default:
      return undefined;
  }
}

function chooseCli(ordered: ReturnType<typeof orderDecodedRecords>): string {
  const counts = new Map<string, number>();
  for (const d of ordered) counts.set(d.rec.cli, (counts.get(d.rec.cli) ?? 0) + 1);
  let best = ordered[0]?.rec.cli ?? "claude";
  let bestCount = -1;
  for (const [cli, count] of counts) {
    if (count > bestCount) {
      best = cli;
      bestCount = count;
    }
  }
  return best;
}

function sniffAdapter(ordered: ReturnType<typeof orderDecodedRecords>): Adapter | undefined {
  for (const d of ordered) {
    const event = d.event;
    if (!isRecord(event)) continue;
    if (typeof event.type === "string" && event.type.startsWith("agent.")) {
      return normalizeClaudeManaged;
    }
    if (event.type === "message.part.delta") return normalizeOpencode;
    if (event.type === "item.started" || event.type === "item.completed") return normalizeCodex;
    if (event.event === "step_update" || (event.event === "init" && isRecord(event.init))) {
      return normalizeAntigravity;
    }
    if (isRecord(event.message) && Array.isArray(event.message.content)) return normalizeAnthropic;
  }
  return undefined;
}
