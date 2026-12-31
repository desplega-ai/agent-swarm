import type {
  ContentBlock,
  SessionNotification,
  SessionUpdate,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import type { CostData, ProviderEvent } from "./types";

function contentToText(content: ContentBlock): string {
  if (content.type === "text") return content.text;
  return JSON.stringify(content);
}

function toolName(update: { kind?: string | null; title?: string | null }): string {
  return update.title ?? update.kind ?? "tool";
}

function toolResult(update: ToolCallUpdate): unknown {
  return {
    status: update.status,
    content: update.content,
    rawOutput: update.rawOutput,
    locations: update.locations,
  };
}

export function translateAcpSessionUpdate(update: SessionUpdate): ProviderEvent[] {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return [
        {
          type: "message",
          role: "assistant",
          content: contentToText(update.content),
          messageId: update.messageId ?? undefined,
        },
      ];
    case "user_message_chunk":
      return [
        {
          type: "message",
          role: "user",
          content: contentToText(update.content),
          messageId: update.messageId ?? undefined,
        },
      ];
    case "agent_thought_chunk":
      return [
        {
          type: "custom",
          name: "acp_agent_thought_chunk",
          data: { content: update.content, messageId: update.messageId ?? null },
        },
      ];
    case "tool_call":
      return [
        {
          type: "tool_start",
          toolCallId: update.toolCallId,
          toolName: toolName(update),
          args: update.rawInput ?? update.content ?? null,
        },
      ];
    case "tool_call_update": {
      if (update.status === "completed" || update.status === "failed") {
        return [
          {
            type: "tool_end",
            toolCallId: update.toolCallId,
            toolName: toolName(update),
            result: toolResult(update),
            isError: update.status === "failed",
          },
        ];
      }
      return [
        {
          type: "progress",
          message: `ACP tool ${update.toolCallId}${update.status ? ` ${update.status}` : " updated"}`,
        },
        {
          type: "custom",
          name: "acp_tool_call_update",
          data: update,
        },
      ];
    }
    case "current_mode_update":
      return [{ type: "custom", name: "acp_current_mode_update", data: update }];
    case "plan":
      return [{ type: "custom", name: "acp_plan", data: update }];
    case "available_commands_update":
      return [{ type: "custom", name: "acp_available_commands_update", data: update }];
    case "config_option_update":
      return [{ type: "custom", name: "acp_config_option_update", data: update }];
    case "session_info_update":
      return [{ type: "custom", name: "acp_session_info_update", data: update }];
    case "usage_update":
      return [
        {
          type: "context_usage",
          contextUsedTokens: update.used,
          contextTotalTokens: update.size,
          contextPercent: update.size > 0 ? update.used / update.size : null,
          outputTokens: null,
          contextFormula: "harness-reported",
        },
      ];
    // ACP adds session-update variants over time (1.4.0 introduced
    // compaction_update, compaction_summary_chunk, plan_update, plan_removed).
    // A generic provider must not drop a turn on an unknown kind, so anything
    // unrecognized passes through verbatim as a custom event.
    default:
      return [
        {
          type: "custom",
          name: `acp_${(update as { sessionUpdate: string }).sessionUpdate}`,
          data: update,
        },
      ];
  }
}

/**
 * The USD cost a `usage_update` reports, or null when it reports none. ACP's
 * `Cost.amount` is the session's cumulative total, not a per-turn delta, so the
 * latest report is the session total. Session costs are recorded in USD, so a
 * cost in another currency is ignored; the raw notification keeps it.
 */
export function acpReportedCostUsd(update: SessionUpdate): number | null {
  if (update.sessionUpdate !== "usage_update" || !update.cost) return null;
  const { amount, currency } = update.cost;
  if (typeof currency !== "string" || currency.trim().toUpperCase() !== "USD") return null;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return null;
  return amount;
}

/**
 * Adds a `token_usage` update to the running counts. Each update reports new
 * tokens only, so they add up. ACP counts cache reads and writes inside
 * `inputTokens` here, and cost rows keep them apart, so they are subtracted.
 * A count that no update reported stays undefined.
 * shortcut: `usage_update.cumulativeUsage` is not read, add it as a fallback when an agent sends it without `token_usage`.
 */
export function addAcpTokenUsage(
  counts: Partial<CostData> | null,
  update: SessionUpdate,
): Partial<CostData> | null {
  if (update.sessionUpdate !== "token_usage") return counts;
  const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } = update.usage;
  // `totalTokens` alone cannot be split into the counts a cost row prices.
  if (inputTokens == null && outputTokens == null) return counts;
  const uncached =
    inputTokens == null
      ? null
      : Math.max(0, inputTokens - (cachedReadTokens ?? 0) - (cachedWriteTokens ?? 0));
  const add = (sum: number | undefined, value: number | null | undefined) =>
    value == null ? sum : (sum ?? 0) + value;
  return {
    inputTokens: add(counts?.inputTokens, uncached),
    outputTokens: add(counts?.outputTokens, outputTokens),
    cacheReadTokens: add(counts?.cacheReadTokens, cachedReadTokens),
    cacheWriteTokens: add(counts?.cacheWriteTokens, cachedWriteTokens),
  };
}

export function translateAcpSessionNotification(
  notification: SessionNotification,
): ProviderEvent[] {
  return translateAcpSessionUpdate(notification.update);
}
