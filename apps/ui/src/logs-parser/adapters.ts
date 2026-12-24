import {
  addDshStepUsage,
  type DshStepUsage,
  normalizeDshStepUsage,
} from "../../../../src/utils/dsh-usage";
import { classifyClaudeThinking, extractReasoning } from "../../../../src/utils/reasoning-events";
import { asString, isRecord, makeItem, resultBlockText, stringifyForDisplay } from "./helpers";
import { resultImages } from "./result-images";
import type { CallUsage, DecodedRecord, LogRole, NormalizedItem } from "./types";

// Exact Codex CLI advisories only; unknown error items must remain errors.
const CODEX_ADVISORIES = new Set([
  "Skill descriptions were shortened to fit the skills context budget. Codex can still see every skill, but some descriptions are shorter. Disable unused skills or plugins to leave more room for the rest.",
]);

export function normalizeAnthropic(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  // Claude logs one assistant line per content block. The lines of one API
  // response share `message.id` and carry the same usage: count it once.
  const seenMessageIds = new Set<string>();

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { role: "system", raw: ev.raw }));
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      continue;
    }

    if (emitStderr(items, d, ev)) continue;

    if (ev.type === "tool_progress") {
      items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
      continue;
    }

    if (isRecord(ev.provider_meta)) {
      items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
      continue;
    }

    if (ev.type === "call_usage") {
      const usage = piCallUsage(ev, d.rec.id);
      items.push(
        usage
          ? makeItem(d, "call_usage", { role: "assistant", usage })
          : makeItem(d, "unknown", { role: "system", raw: ev }),
      );
      continue;
    }

    const message = isRecord(ev.message) ? ev.message : undefined;
    const rawContent = message?.content;
    const role = roleFromAnthropicEvent(ev, message);
    // Set on the events a sub-agent emits: the id of the Agent/Task call
    // that spawned it.
    const parentToolUseId =
      typeof ev.parent_tool_use_id === "string" && ev.parent_tool_use_id
        ? ev.parent_tool_use_id
        : undefined;

    if (ev.type === "assistant" && message) {
      const messageId = asString(message.id);
      if (!messageId || !seenMessageIds.has(messageId)) {
        const usage = anthropicCallUsage(message, messageId ?? d.rec.id, parentToolUseId);
        if (usage) {
          if (messageId) seenMessageIds.add(messageId);
          items.push(makeItem(d, "call_usage", { role: "assistant", usage, parentToolUseId }));
        }
      }
    }

    if (typeof rawContent === "string") {
      items.push(makeItem(d, "text", { role, text: rawContent, parentToolUseId }));
      continue;
    }

    if (!Array.isArray(rawContent) || rawContent.length === 0) {
      const type = asString(ev.type);
      const kind =
        type === "result" ? "result" : knownLifecycleType(type) ? "lifecycle" : "unknown";
      items.push(
        makeItem(d, kind, { role: "system", meta: ev, raw: kind === "unknown" ? ev : undefined }),
      );
      continue;
    }

    const firstBlockItem = items.length;
    for (const block of rawContent) {
      if (!isRecord(block)) {
        items.push(makeItem(d, "unknown", { role: "system", raw: block }));
        continue;
      }

      switch (block.type) {
        case "text": {
          items.push(makeItem(d, "text", { role, text: String(block.text ?? "") }));
          break;
        }
        case "thinking": {
          items.push(
            makeItem(d, "reasoning", {
              role,
              text: String(block.thinking ?? block.text ?? ""),
            }),
          );
          break;
        }
        case "tool_use": {
          items.push(
            makeItem(d, "tool_call", {
              role,
              tool: {
                id: String(block.id ?? ""),
                name: String(block.name ?? "unknown"),
                input: block.input,
              },
            }),
          );
          break;
        }
        case "tool_result": {
          items.push(
            makeItem(d, "tool_result", {
              role: "user",
              result: {
                id: String(block.tool_use_id ?? ""),
                payload: block.content,
                isError: block.is_error === true,
              },
              meta: isRecord(block.details) ? { details: block.details } : undefined,
            }),
          );
          break;
        }
        default: {
          items.push(makeItem(d, "unknown", { role: "system", raw: block }));
          break;
        }
      }
    }
    if (parentToolUseId) {
      for (let i = firstBlockItem; i < items.length; i++)
        items[i].parentToolUseId = parentToolUseId;
    }
  }

  tagClaudeUpdates(ordered, items);
  return items;
}

/**
 * Claude 5.1+ writes a short pre-tool update as the last of two or more
 * thinking blocks before a `tool_use`. That block becomes a progress text
 * item, not reasoning. Nothing is dropped.
 *
 * Mirrors the server's `reasoningKind` exactly (`classifyClaudeUpdate` in
 * src/be/db/session-log-reasoning.ts): the run is the thinking lines of the
 * tool's `message.id` at the consecutive lineNumbers directly before the
 * tool_use line, read per line with the same `extractReasoning`. Any other
 * line in between (another message, text, tool_progress, unparsable) or a
 * missing lineNumber ends the run.
 */
function tagClaudeUpdates(ordered: DecodedRecord[], items: NormalizedItem[]): void {
  const lineKey = (d: DecodedRecord, lineNumber: number) =>
    `${d.rec.sessionId}\u0000${d.rec.iteration}\u0000${lineNumber}`;
  // Thinking lines by position; null marks a duplicated lineNumber, which ends a run.
  const thinkingAt = new Map<string, { recId: string; messageId: string } | null>();
  const toolLines: Array<{ d: DecodedRecord; messageId: string }> = [];
  for (const d of ordered) {
    if (d.rec.cli !== "claude") continue;
    const line = extractReasoning("claude", d.rec.content);
    const messageId = line.reasoning?.messageId;
    if (messageId) {
      const key = lineKey(d, d.rec.lineNumber);
      thinkingAt.set(key, thinkingAt.has(key) ? null : { recId: d.rec.id, messageId });
    }
    if (line.toolUseMessageId) toolLines.push({ d, messageId: line.toolUseMessageId });
  }
  if (toolLines.length === 0) return;

  const lastThinkingItem = new Map<string, NormalizedItem>();
  for (const item of items) if (item.kind === "reasoning") lastThinkingItem.set(item.recId, item);

  for (const { d, messageId } of toolLines) {
    const run: string[] = [];
    for (let n = d.rec.lineNumber - 1; ; n--) {
      const at = thinkingAt.get(lineKey(d, n));
      if (!at || at.messageId !== messageId) break;
      run.unshift(at.recId);
    }
    const kinds = classifyClaudeThinking([
      ...run.map(() => ({ type: "thinking" })),
      { type: "tool_use" },
    ]);
    kinds.forEach((kind, i) => {
      const item = kind === "update" ? lastThinkingItem.get(run[i] as string) : undefined;
      if (!item) return;
      item.kind = "text";
      item.progress = true;
    });
  }
}

export function normalizeAcp(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  const toolCalls = new Map<string, NormalizedItem>();

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { role: "system", raw: ev.raw }));
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      continue;
    }

    if (emitStderr(items, d, ev)) continue;

    const rawUpdate = isRecord(ev.update) ? ev.update : undefined;
    if (
      typeof rawUpdate?.sessionUpdate === "string" ||
      (ev.type === "acp_log_truncated" && typeof ev.sessionUpdate === "string")
    ) {
      // The corresponding normalized ProviderEvent is persisted immediately
      // after this raw notification. Keep the raw row in `ordered` for
      // diagnostics without rendering duplicate transcript content.
      continue;
    }

    switch (ev.type) {
      case "acp_log_truncated": {
        // Session initialization can contain an enormous model catalog. Keep
        // its diagnostic row, but render only the compact lifecycle marker.
        if (ev.originalType !== "session_init") {
          items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
          break;
        }
        items.push(
          makeItem(d, "lifecycle", {
            role: "system",
            meta: {
              type: "session_init",
              sessionId: ev.sessionId,
              truncated: true,
            },
          }),
        );
        break;
      }
      case "message": {
        const role = ev.role === "user" ? "user" : "assistant";
        appendAcpChunk(
          items,
          d,
          "text",
          role,
          String(ev.content ?? ""),
          typeof ev.messageId === "string" ? ev.messageId : undefined,
        );
        break;
      }
      case "tool_start": {
        const call = makeItem(d, "tool_call", {
          role: "assistant",
          tool: {
            id: String(ev.toolCallId ?? ""),
            name: String(ev.toolName ?? "tool"),
            input: ev.args,
          },
        });
        toolCalls.set(String(ev.toolCallId ?? ""), call);
        items.push(call);
        break;
      }
      case "tool_end": {
        const result = isRecord(ev.result) ? ev.result : undefined;
        const call = toolCalls.get(String(ev.toolCallId ?? ""));
        if (call) {
          call.meta = {
            ...(isRecord(call.meta) ? call.meta : {}),
            ...result,
            title: ev.toolName,
          };
        }
        items.push(
          makeItem(d, "tool_result", {
            role: "user",
            result: {
              id: String(ev.toolCallId ?? ""),
              payload: acpToolPayload(result) ?? ev.result,
              isError: result?.status === "failed",
            },
          }),
        );
        break;
      }
      case "custom": {
        const data = isRecord(ev.data) ? ev.data : undefined;
        if (ev.name === "acp_agent_thought_chunk") {
          const content = data?.content;
          const text =
            isRecord(content) && content.type === "text"
              ? String(content.text ?? "")
              : resultBlockText(content);
          appendAcpChunk(
            items,
            d,
            "reasoning",
            "assistant",
            text,
            typeof data?.messageId === "string" ? data.messageId : undefined,
          );
        } else if (ev.name === "acp_tool_call_update" && data) {
          const call = toolCalls.get(String(data.toolCallId ?? ""));
          if (call?.tool) {
            // ACP starts with partial input; updates are snapshots, not deltas.
            // Keep the original tool name: later titles describe the output.
            if (data.rawInput !== undefined) {
              call.tool.input =
                isRecord(call.tool.input) && isRecord(data.rawInput)
                  ? { ...call.tool.input, ...data.rawInput }
                  : data.rawInput;
            }
            call.meta = { ...(isRecord(call.meta) ? call.meta : {}), ...data };
            call.coveredRecIds = [...(call.coveredRecIds ?? []), d.rec.id];
          } else {
            // Preserve unmatched updates when viewing a partial log window.
            items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
          }
        } else if (ev.name !== "acp_available_commands_update") {
          items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        }
        break;
      }
      case "result": {
        items.push(makeItem(d, "result", { role: "system", meta: ev }));
        break;
      }
      case "error": {
        items.push(
          makeItem(d, "text", {
            role: "system",
            text: `[acp error] ${String(ev.message ?? "unknown error")}`,
          }),
        );
        break;
      }
      case "progress": {
        // Only suppress the provider's generated duplicate for a known call.
        const match = /^ACP tool (\S+) (?:pending|in_progress|completed|failed|updated)$/.exec(
          String(ev.message ?? ""),
        );
        if (!match?.[1] || !toolCalls.has(match[1])) {
          items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        }
        break;
      }
      case "session_init":
      case "context_usage": {
        items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        break;
      }
      default: {
        items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
        break;
      }
    }
  }

  return items;
}

function acpToolPayload(result: Record<string, unknown> | undefined): unknown {
  if (Array.isArray(result?.content) && result.content.length > 0) {
    // ACP wraps ContentBlocks in ToolCallContent; unwrap before the shared
    // result renderer so plain tool output does not become protocol JSON.
    return {
      content: result.content.map((part) =>
        isRecord(part) && part.type === "content" ? part.content : part,
      ),
    };
  }
  return result?.rawOutput;
}

function appendAcpChunk(
  items: NormalizedItem[],
  d: DecodedRecord,
  kind: "text" | "reasoning",
  role: LogRole,
  text: string,
  messageId: string | undefined,
): void {
  const previous = items.at(-1);
  const previousMeta = isRecord(previous?.meta) ? previous.meta : undefined;
  const previousMessageId =
    typeof previousMeta?.messageId === "string" ? previousMeta.messageId : undefined;
  if (previous?.kind === kind && previous.role === role && previousMessageId === messageId) {
    previous.text = `${previous.text ?? ""}${text}`;
    previous.coveredRecIds = [...(previous.coveredRecIds ?? []), d.rec.id];
    return;
  }
  items.push(makeItem(d, kind, { role, text, meta: messageId ? { messageId } : undefined }));
}

export function normalizeCodex(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  const toolCallById = new Map<string, NormalizedItem>();
  const textByItemId = new Map<string, NormalizedItem>();
  const unknownById = new Map<string, NormalizedItem>();
  const completedTextKeys = new Set<string>();

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { role: "system", raw: ev.raw }));
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      continue;
    }

    if (emitStderr(items, d, ev)) continue;

    const item = isRecord(ev.item) ? ev.item : undefined;
    switch (ev.type) {
      case "item.started": {
        if (!item) {
          items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
          break;
        }
        switch (item.type) {
          case "command_execution":
          case "mcp_tool_call":
          case "collab_tool_call":
          case "web_search":
          case "todo_list": {
            upsertCodexToolCall(items, toolCallById, d, item);
            break;
          }
          case "file_change":
            // The completed event carries the actual diff; a pending file-change
            // row has no useful content and would only duplicate that result.
            break;
          case "agent_message":
          case "reasoning":
            // These starts contain no text. Their completed event is the single
            // readable transcript row, so intentionally omit the empty marker.
            break;
          default: {
            const userMessage = codexUserMessage(item);
            if (userMessage) {
              upsertCodexText(items, textByItemId, d, item, "user", userMessage, "replace");
            } else {
              upsertCodexUnknown(items, unknownById, d, ev, item, "running");
            }
          }
        }
        break;
      }
      case "item.updated": {
        if (item?.type === "todo_list") {
          // Codex emits repeated snapshots for the same todo item. Update the
          // existing call in place so the transcript shows one current list.
          upsertCodexToolCall(items, toolCallById, d, item);
        } else {
          upsertCodexUnknown(items, unknownById, d, ev, item, "running");
        }
        break;
      }
      case "item.completed": {
        if (!item) {
          items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
          break;
        }
        switch (item.type) {
          case "command_execution":
          case "mcp_tool_call": {
            items.push(
              makeItem(d, "tool_result", {
                role: "user",
                result: {
                  id: String(item.id ?? ""),
                  payload: item.result ?? item.aggregated_output ?? "",
                  isError:
                    (typeof item.exit_code === "number" && item.exit_code !== 0) ||
                    item.status === "failed" ||
                    item.error != null,
                },
              }),
            );
            break;
          }
          case "collab_tool_call": {
            items.push(
              makeItem(d, "tool_result", {
                role: "user",
                result: {
                  id: String(item.id ?? ""),
                  payload: codexCollabDetails(item),
                  isError: item.status === "failed",
                },
              }),
            );
            break;
          }
          case "error": {
            const message = asString(item.message) ?? "Codex error";
            const isAdvisory = CODEX_ADVISORIES.has(message);
            items.push(
              makeItem(d, isAdvisory ? "lifecycle" : "result", {
                role: "system",
                meta: {
                  ...item,
                  type: isAdvisory ? "codex_notice" : "codex_error",
                  output: message,
                  isError: !isAdvisory,
                },
              }),
            );
            break;
          }
          case "agent_message": {
            if (typeof item.text === "string") {
              upsertCodexText(items, textByItemId, d, item, "assistant", item.text, "replace");
              const id = asString(item.id);
              if (id) completedTextKeys.add(codexTextKey(d, id));
            }
            break;
          }
          case "reasoning": {
            const summary = Array.isArray(item.summary)
              ? item.summary
                  .filter((value): value is string => typeof value === "string")
                  .join("\n")
              : asString(item.summary);
            const content = Array.isArray(item.content)
              ? item.content
                  .filter((value): value is string => typeof value === "string")
                  .join("\n")
              : undefined;
            const text = asString(item.text) || summary || content;
            if (text) items.push(makeItem(d, "reasoning", { role: "assistant", text }));
            break;
          }
          case "file_change": {
            items.push(makeItem(d, "file_change", { role: "system", diff: item.changes ?? item }));
            break;
          }
          case "todo_list": {
            upsertCodexToolCall(items, toolCallById, d, item);
            items.push(
              makeItem(d, "tool_result", {
                role: "user",
                result: { id: String(item.id ?? ""), payload: item },
              }),
            );
            break;
          }
          case "web_search": {
            items.push(
              makeItem(d, "tool_result", {
                role: "user",
                result: { id: String(item.id ?? ""), payload: item },
              }),
            );
            break;
          }
          default: {
            const userMessage = codexUserMessage(item);
            if (userMessage) {
              upsertCodexText(items, textByItemId, d, item, "user", userMessage, "replace");
            } else {
              const failed =
                (typeof item.exit_code === "number" && item.exit_code !== 0) ||
                item.status === "failed" ||
                item.error != null;
              upsertCodexUnknown(items, unknownById, d, ev, item, failed ? "failed" : "completed");
            }
            break;
          }
        }
        break;
      }
      case "message.delta": {
        const itemId = asString(ev.item_id);
        const delta = asString(ev.delta);
        if (!itemId || delta === undefined) {
          items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
          break;
        }
        const key = codexTextKey(d, itemId);
        if (completedTextKeys.has(key)) {
          const completed = textByItemId.get(key);
          if (completed) {
            completed.coveredRecIds = [...new Set([...(completed.coveredRecIds ?? []), d.rec.id])];
          }
          break;
        }
        upsertCodexText(items, textByItemId, d, { id: itemId }, "assistant", delta, "append");
        break;
      }
      case "turn.completed": {
        items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        break;
      }
      case "context.updated": {
        const usage = codexCallUsage(ev, d.rec.id);
        items.push(
          usage
            ? makeItem(d, "call_usage", { role: "assistant", usage })
            : makeItem(d, "lifecycle", { role: "system", meta: ev }),
        );
        break;
      }
      case "thread.started":
      case "turn.started":
      case "turn.failed": {
        items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        break;
      }
      default: {
        items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
        break;
      }
    }
  }

  return items;
}

export function normalizeClaudeManaged(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { role: "system", raw: ev.raw }));
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      continue;
    }

    if (emitStderr(items, d, ev)) continue;

    switch (ev.type) {
      case "agent.message": {
        const text = resultBlockText(ev.content);
        if (text) items.push(makeItem(d, "text", { role: "assistant", text }));
        break;
      }
      case "user.message": {
        const text = resultBlockText(ev.content);
        if (text) items.push(makeItem(d, "text", { role: "user", text }));
        break;
      }
      case "agent.tool_use": {
        items.push(
          makeItem(d, "tool_call", {
            role: "assistant",
            tool: {
              id: String(ev.id ?? ""),
              name: String(ev.name ?? "tool"),
              input: ev.input,
            },
          }),
        );
        break;
      }
      case "agent.mcp_tool_use": {
        const server = String(ev.mcp_server_name ?? "mcp");
        const name = String(ev.name ?? "unknown");
        items.push(
          makeItem(d, "tool_call", {
            role: "assistant",
            tool: {
              id: String(ev.id ?? ""),
              name: `${server}.${name}`,
              input: ev.input,
            },
          }),
        );
        break;
      }
      case "agent.tool_result": {
        items.push(
          makeItem(d, "tool_result", {
            role: "user",
            result: {
              id: String(ev.tool_use_id ?? ""),
              payload: ev.content ?? "",
              isError: ev.is_error === true,
            },
          }),
        );
        break;
      }
      case "agent.mcp_tool_result": {
        items.push(
          makeItem(d, "tool_result", {
            role: "user",
            result: {
              id: String(ev.mcp_tool_use_id ?? ""),
              payload: ev.content ?? "",
              isError: ev.is_error === true,
            },
          }),
        );
        break;
      }
      default: {
        items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        break;
      }
    }
  }

  return items;
}

export function normalizeOpencode(ordered: DecodedRecord[]): NormalizedItem[] {
  const partType = new Map<string, string>();
  const streamedPartIds = new Set<string>();
  const partUpdateRecIds = new Map<string, string[]>();
  const toolPartByCallId = new Map<
    string,
    {
      toolName: string;
      input: unknown;
      isError?: boolean;
      recIds: string[];
      attachments?: unknown[];
    }
  >();
  const items: NormalizedItem[] = [];
  // OpenCode 2: text and reasoning arrive as `session.{text,reasoning}.ended`
  // per part. The adapter also mirrors each text end as a cumulative `message`
  // per assistant message, so the parts win and the mirror is a fallback.
  const v2PartRecIds = new Map<string, string[]>();
  const v2TextMessageIds = new Set<string>();
  const lastMessageMirror = new Map<string, string>();

  for (const d of ordered) {
    const ev = d.event;
    if (!isRecord(ev)) continue;
    const v2Part = opencodeV2PartKey(ev);
    if (v2Part) {
      v2PartRecIds.set(v2Part.key, [...(v2PartRecIds.get(v2Part.key) ?? []), d.rec.id]);
      if (ev.type === "session.text.ended") v2TextMessageIds.add(v2Part.messageId);
    }
    if (ev.type === "message" && ev.messageId != null) {
      lastMessageMirror.set(String(ev.messageId), d.rec.id);
    }
    const props = isRecord(ev.properties) ? ev.properties : undefined;
    const part = props && isRecord(props.part) ? props.part : undefined;
    if (ev.type === "message.part.delta") {
      const partId = props?.partID ?? props?.partId;
      if (partId) streamedPartIds.add(String(partId));
    }
    if (ev.type === "message.part.updated" && part?.id) {
      const partId = String(part.id);
      partType.set(partId, String(part.type ?? "text"));
      partUpdateRecIds.set(partId, [...(partUpdateRecIds.get(partId) ?? []), d.rec.id]);
    }
    if (ev.type === "message.part.updated" && part?.type === "tool") {
      const callId = opencodeToolCallId(part);
      const toolName = typeof part.tool === "string" ? part.tool : "tool";
      const state = isRecord(part.state) ? part.state : undefined;
      if (callId) {
        const prev = toolPartByCallId.get(callId);
        const input = opencodeRichInput(state) ?? prev?.input;
        const status = typeof state?.status === "string" ? state.status : undefined;
        const isError =
          status === "error" || state?.error != null
            ? true
            : status === "completed"
              ? false
              : prev?.isError;
        toolPartByCallId.set(callId, {
          toolName,
          input,
          isError,
          attachments: Array.isArray(state?.attachments) ? state.attachments : prev?.attachments,
          recIds: [...(prev?.recIds ?? []), d.rec.id],
        });
      }
    }
  }

  const acc = new Map<string, { chunks: string[]; first: DecodedRecord; recIds: string[] }>();
  const orderedOutput: Array<
    | { kind: "part"; partId: string }
    | { kind: "item"; item: NormalizedItem }
    | { kind: "event"; d: DecodedRecord; event: Record<string, unknown> }
  > = [];

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      orderedOutput.push({ kind: "event", d, event: { type: "parse_error", raw: ev.raw } });
      continue;
    }
    if (!isRecord(ev)) {
      orderedOutput.push({ kind: "event", d, event: { type: "unknown", raw: ev } });
      continue;
    }

    if (ev.type === "message.part.delta") {
      const props = isRecord(ev.properties) ? ev.properties : undefined;
      const partId = props?.partID ?? props?.partId;
      if (!partId) {
        orderedOutput.push({ kind: "event", d, event: ev });
        continue;
      }
      const id = String(partId);
      const stream = acc.get(id);
      if (!stream) {
        acc.set(id, { chunks: [String(props?.delta ?? "")], first: d, recIds: [] });
        orderedOutput.push({ kind: "part", partId: id });
      } else {
        stream.chunks.push(String(props?.delta ?? ""));
        stream.recIds.push(d.rec.id);
      }
      continue;
    }

    if (ev.type === "message.part.updated") {
      const props = isRecord(ev.properties) ? ev.properties : undefined;
      const part = props && isRecord(props.part) ? props.part : undefined;
      const partId = part?.id ? String(part.id) : undefined;
      if (partId && (streamedPartIds.has(partId) || part?.type === "tool")) continue;
    }

    // OpenCode 2 raw tool events are covered by the adapter's tool_start /
    // tool_end mirrors; text and reasoning deltas by their `.ended` part.
    if (typeof ev.type === "string" && OPENCODE_V2_COVERED.test(ev.type)) continue;

    if (ev.type === "message") {
      const messageId = ev.messageId == null ? undefined : String(ev.messageId);
      if (messageId && v2TextMessageIds.has(messageId)) continue;
      if (messageId && lastMessageMirror.get(messageId) !== d.rec.id) continue;
    }

    if (ev.type === "session.text.ended" || ev.type === "session.reasoning.ended") {
      const v2Part = opencodeV2PartKey(ev);
      const text = asString((ev.data as Record<string, unknown>).text) ?? "";
      if (!v2Part || !text.trim()) continue;
      orderedOutput.push({
        kind: "item",
        item: makeItem(d, ev.type === "session.reasoning.ended" ? "reasoning" : "text", {
          role: "assistant",
          text,
          meta: { assistantMessageID: v2Part.messageId, ordinal: v2Part.ordinal },
          coveredRecIds: (v2PartRecIds.get(v2Part.key) ?? []).filter((id) => id !== d.rec.id),
        }),
      });
      continue;
    }

    // Part updates used for streamed text typing/tool enrichment are covered by
    // their aggregate item. Other part updates remain low-key lifecycle rows.
    orderedOutput.push({ kind: "event", d, event: ev });
  }

  for (const output of orderedOutput) {
    if (output.kind === "item") {
      items.push(output.item);
      continue;
    }
    if (output.kind === "part") {
      const stream = acc.get(output.partId);
      if (!stream) continue;
      const type = partType.get(output.partId);
      items.push(
        makeItem(stream.first, type === "reasoning" ? "reasoning" : "text", {
          role: "assistant",
          text: stream.chunks.join(""),
          meta: { partID: output.partId, rawCount: stream.chunks.length },
          coveredRecIds: [
            ...new Set([...stream.recIds, ...(partUpdateRecIds.get(output.partId) ?? [])]),
          ],
        }),
      );
      continue;
    }

    emitOpencodeEvent(items, output.d, output.event, toolPartByCallId);
  }

  return items;
}

function emitOpencodeEvent(
  items: NormalizedItem[],
  d: DecodedRecord,
  event: Record<string, unknown>,
  toolPartByCallId: Map<
    string,
    {
      toolName: string;
      input: unknown;
      isError?: boolean;
      recIds: string[];
      attachments?: unknown[];
    }
  >,
) {
  switch (event.type) {
    case "parse_error": {
      items.push(makeItem(d, "parse_error", { role: "system", raw: event.raw }));
      break;
    }
    case "stderr":
    case "raw_stderr": {
      emitStderr(items, d, event);
      break;
    }
    case "tool_start": {
      const callId = String(event.toolCallId ?? "");
      const rich = toolPartByCallId.get(callId);
      items.push(
        makeItem(d, "tool_call", {
          role: "assistant",
          tool: {
            id: callId,
            name: rich?.toolName ?? String(event.toolName ?? "tool"),
            input: hasPresentInput(rich?.input) ? rich?.input : event.args,
          },
          coveredRecIds: rich?.recIds,
        }),
      );
      break;
    }
    case "tool_end": {
      const callId = String(event.toolCallId ?? "");
      const rich = toolPartByCallId.get(callId);
      items.push(
        makeItem(d, "tool_result", {
          role: "user",
          result: {
            id: callId,
            payload:
              rich?.attachments && resultImages(rich.attachments).length > 0
                ? { output: event.result, attachments: rich.attachments }
                : event.result,
            isError: rich?.isError ?? event.isError === true,
          },
          coveredRecIds: rich?.recIds,
        }),
      );
      break;
    }
    case "result": {
      items.push(makeItem(d, "result", { role: "system", meta: event }));
      break;
    }
    case "context_usage": {
      items.push(makeItem(d, "lifecycle", { role: "system", meta: event }));
      break;
    }
    case "session_init": {
      items.push(makeItem(d, "lifecycle", { role: "system", meta: event }));
      break;
    }
    case "message": {
      const text = asString(event.content) ?? "";
      if (!text.trim()) break;
      items.push(
        makeItem(d, "text", {
          role: event.role === "user" ? "user" : "assistant",
          text,
          meta: { messageId: event.messageId },
        }),
      );
      break;
    }
    case "error": {
      const msg = asString(event.message) ?? "session error";
      items.push(makeItem(d, "text", { role: "system", text: `opencode error: ${msg}` }));
      break;
    }
    case "server.heartbeat":
    case "server.connected": {
      break;
    }
    case "file.edited":
    case "session.diff": {
      items.push(makeItem(d, "file_change", { role: "system", diff: event.properties ?? event }));
      break;
    }
    case "session.step.ended": {
      const usage = opencodeCallUsage(event, d.rec.id);
      items.push(
        usage
          ? makeItem(d, "call_usage", { role: "assistant", usage })
          : makeItem(d, "lifecycle", { role: "system", meta: event }),
      );
      break;
    }
    case "session.error": {
      const props = isRecord(event.properties) ? event.properties : undefined;
      const error = props && isRecord(props.error) ? props.error : undefined;
      const data = error && isRecord(error.data) ? error.data : undefined;
      const msg = data?.message ?? error?.name ?? "session error";
      items.push(makeItem(d, "text", { role: "system", text: `opencode error: ${msg}` }));
      break;
    }
    default: {
      const type = asString(event.type) ?? "";
      if (
        type === "message.updated" ||
        type === "message.part.updated" ||
        type === "plugin.added" ||
        type === "catalog.updated" ||
        type === "reference.updated" ||
        type === "integration.updated" ||
        type === "todo.updated" ||
        type.startsWith("permission.") ||
        type.startsWith("session.") ||
        type.startsWith("file.watcher.")
      ) {
        items.push(makeItem(d, "lifecycle", { role: "system", meta: event }));
      } else if (type.startsWith("server.")) {
        break;
      } else {
        items.push(makeItem(d, "unknown", { role: "system", raw: event }));
      }
      break;
    }
  }
}

// dsh names its file tools in lowercase; map them to the names the viewer
// renders as file tools (icon + path detail).
const DSH_TOOL_NAMES: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  glob: "Glob",
  grep: "Grep",
  ls: "LS",
};

/**
 * dsh (`dsh --json`) prints one flat event per line: `session`, `status`
 * (turn_start / step_start / step_end / turn_end), `text`, `tool_call`,
 * `tool_result`, `final`, `error`. The runner stores each line verbatim.
 */
export function normalizeDsh(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  let turnUsage: DshStepUsage | undefined;
  let turnSteps = 0;
  let lastAssistantText: string | undefined;

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { role: "system", raw: ev.raw }));
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      continue;
    }

    if (emitStderr(items, d, ev)) continue;

    switch (ev.type) {
      case "session": {
        items.push(
          makeItem(d, "lifecycle", { role: "system", meta: { ...ev, type: "session.started" } }),
        );
        break;
      }
      case "thinking": {
        // Emitted once a reasoning block is committed, when an effort is set.
        const text = dshText(ev.text, ev.truncated);
        if (text) items.push(makeItem(d, "reasoning", { role: "assistant", text }));
        break;
      }
      case "model": {
        // Written by the swarm adapter, not dsh: the model the patch selected.
        const effort = asString(ev.reasoningEffort);
        const subtype = `${asString(ev.provider) ?? "?"} · ${asString(ev.model) ?? "?"}${effort ? ` · effort ${effort}` : ""}`;
        items.push(
          makeItem(d, "lifecycle", {
            role: "system",
            meta: { ...ev, type: "model.selected", subtype },
          }),
        );
        break;
      }
      case "text": {
        const text = dshText(ev.text, ev.truncated);
        lastAssistantText = text;
        items.push(makeItem(d, "text", { role: "assistant", text }));
        break;
      }
      case "tool_call": {
        const tool = asString(ev.tool) ?? "tool";
        items.push(
          makeItem(d, "tool_call", {
            role: "assistant",
            tool: {
              id: String(ev.callId ?? ""),
              name: DSH_TOOL_NAMES[tool] ?? tool,
              input: ev.input ?? {},
            },
          }),
        );
        break;
      }
      case "tool_result": {
        items.push(
          makeItem(d, "tool_result", {
            role: "user",
            result: {
              id: String(ev.callId ?? ""),
              payload: dshText(ev.result, ev.truncated),
              isError: ev.status === "error",
            },
          }),
        );
        break;
      }
      case "status": {
        switch (ev.phase) {
          case "turn_start": {
            turnUsage = undefined;
            turnSteps = 0;
            items.push(
              makeItem(d, "lifecycle", { role: "system", meta: { ...ev, type: "turn.started" } }),
            );
            break;
          }
          case "step_start":
            // Carries only turn/step counters; step_end holds the usage.
            break;
          case "step_end": {
            turnSteps += 1;
            const step = normalizeDshStepUsage(ev.usage);
            if (step) turnUsage = addDshStepUsage(turnUsage, step);
            break;
          }
          case "turn_end": {
            const reason = isRecord(ev.reason) ? ev.reason : {};
            if (reason.kind === "completed") {
              items.push(
                makeItem(d, "lifecycle", {
                  role: "system",
                  meta: {
                    ...ev,
                    type: "turn.completed",
                    // dsh steps are model calls; the cost sidebar counts turns.
                    steps: turnSteps,
                    usage: turnUsage && {
                      // Codex-style: input includes the cached share.
                      input_tokens: turnUsage.input + turnUsage.cacheRead + turnUsage.cacheWrite,
                      cached_input_tokens: turnUsage.cacheRead,
                      output_tokens: turnUsage.output,
                    },
                  },
                }),
              );
            } else {
              const error = isRecord(reason.error) ? reason.error : undefined;
              const kind = asString(reason.kind) ?? "unknown";
              items.push(
                makeItem(d, "result", {
                  role: "system",
                  meta: {
                    ...ev,
                    type: "dsh_turn_error",
                    subtype: kind,
                    isError: true,
                    output: asString(error?.message) ?? `dsh turn ended: ${kind}`,
                    usage: turnUsage && {
                      input_tokens: turnUsage.input,
                      cache_read_input_tokens: turnUsage.cacheRead,
                      ...(turnUsage.cacheWrite > 0
                        ? { cache_creation_input_tokens: turnUsage.cacheWrite }
                        : {}),
                      output_tokens: turnUsage.output,
                    },
                  },
                }),
              );
            }
            turnUsage = undefined;
            turnSteps = 0;
            break;
          }
          default: {
            items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
          }
        }
        break;
      }
      case "final": {
        const text = asString(ev.text) ?? "";
        // An errored turn ends with an empty final (the error row already says
        // why), and a normal one repeats the last assistant text. Only a final
        // that adds something gets its own row.
        if (!text || text === lastAssistantText) break;
        items.push(
          makeItem(d, "result", {
            role: "system",
            meta: { ...ev, type: "dsh_final", subtype: "success", output: text },
          }),
        );
        break;
      }
      case "error": {
        items.push(
          makeItem(d, "result", {
            role: "system",
            meta: {
              ...ev,
              type: "dsh_error",
              subtype: "error",
              isError: true,
              output: asString(ev.message) ?? "dsh error",
            },
          }),
        );
        break;
      }
      default: {
        items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      }
    }
  }

  return items;
}

// Cursor's local tools, mapped to the names the viewer renders as file and
// shell tools.
const CURSOR_TOOL_NAMES: Record<string, string> = {
  shell: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  glob: "Glob",
  grep: "Grep",
  ls: "LS",
};

/** Cursor reports MCP calls as tool `mcp`; name them like claude's `mcp__<server>__<tool>`. */
function cursorTool(name: string, args: unknown): { name: string; input: unknown } {
  if (name === "mcp" && isRecord(args) && typeof args.toolName === "string") {
    const server = asString(args.providerIdentifier) ?? "agent-swarm";
    return { name: `mcp__${server}__${args.toolName}`, input: args.args ?? {} };
  }
  // The viewer reads a file search's target from claude's `pattern`.
  if (name === "glob" && isRecord(args)) {
    return { name: "Glob", input: { ...args, pattern: args.globPattern } };
  }
  return { name: CURSOR_TOOL_NAMES[name] ?? name, input: args ?? {} };
}

/** A Cursor tool result: `{status, value}`, MCP values carry `content[].text.text`. */
function cursorResultText(result: unknown): string {
  const value = isRecord(result) && "value" in result ? result.value : result;
  if (isRecord(value) && Array.isArray(value.content)) {
    return value.content
      .map((c) => {
        if (!isRecord(c)) return stringifyForDisplay(c);
        const text = isRecord(c.text) ? c.text.text : c.text;
        return typeof text === "string" ? text : stringifyForDisplay(c);
      })
      .join("\n");
  }
  if (isRecord(value) && typeof value.stdout === "string") {
    return [value.stdout, asString(value.stderr)].filter(Boolean).join("\n");
  }
  return resultBlockText(value);
}

/**
 * The cursor adapter (`@cursor/sdk`) stores each `SDKMessage` verbatim:
 * `status` (RUNNING / FINISHED / ERROR / CANCELLED), `assistant` text chunks,
 * `tool_call` (running, then completed or error, same `call_id`), `thinking`,
 * `usage` (once per run), plus the adapter's own `model` line.
 */
export function normalizeCursor(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  let usage: Record<string, unknown> | undefined;
  // Cursor streams assistant text in small chunks: one row per text run.
  let text: NormalizedItem | undefined;

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { role: "system", raw: ev.raw }));
      text = undefined;
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
      text = undefined;
      continue;
    }
    if (emitStderr(items, d, ev)) {
      text = undefined;
      continue;
    }

    if (ev.type === "assistant") {
      const message = isRecord(ev.message) ? ev.message : {};
      const chunk = (Array.isArray(message.content) ? message.content : [])
        .filter((b) => isRecord(b) && b.type === "text")
        .map((b) => String((b as Record<string, unknown>).text ?? ""))
        .join("");
      if (!chunk) continue;
      if (text) {
        text.text = `${text.text ?? ""}${chunk}`;
        text.coveredRecIds = [...(text.coveredRecIds ?? []), d.rec.id];
      } else {
        text = makeItem(d, "text", { role: "assistant", text: chunk });
        items.push(text);
      }
      continue;
    }
    text = undefined;

    switch (ev.type) {
      case "model": {
        // Written by the swarm adapter: the model selection it sent.
        const model = isRecord(ev.model) ? ev.model : {};
        const params = Array.isArray(model.params)
          ? model.params
              .filter(isRecord)
              .map((p) => `${asString(p.id)}=${asString(p.value)}`)
              .join(", ")
          : "";
        const subtype = `${asString(ev.provider) ?? "cursor"} · ${asString(model.id) ?? "?"}${params ? ` · ${params}` : ""}`;
        items.push(
          makeItem(d, "lifecycle", {
            role: "system",
            meta: { ...ev, type: "model.selected", subtype },
          }),
        );
        break;
      }
      case "thinking": {
        const thought = asString(ev.text);
        if (!thought) break;
        // Streamed in small chunks too: one row until another event adds a row.
        const last = items.at(-1);
        if (last?.kind === "reasoning") {
          last.text = `${last.text ?? ""}${thought}`;
          last.coveredRecIds = [...(last.coveredRecIds ?? []), d.rec.id];
        } else {
          items.push(makeItem(d, "reasoning", { role: "assistant", text: thought }));
        }
        break;
      }
      case "user": {
        const message = isRecord(ev.message) ? ev.message : {};
        items.push(makeItem(d, "text", { role: "user", text: resultBlockText(message.content) }));
        break;
      }
      case "tool_call": {
        const id = String(ev.call_id ?? "");
        if (ev.status === "running") {
          const tool = cursorTool(asString(ev.name) ?? "tool", ev.args);
          items.push(makeItem(d, "tool_call", { role: "assistant", tool: { id, ...tool } }));
        } else {
          items.push(
            makeItem(d, "tool_result", {
              role: "user",
              result: {
                id,
                payload: cursorResultText(ev.result),
                isError:
                  ev.status === "error" || (isRecord(ev.result) && ev.result.status === "error"),
              },
            }),
          );
        }
        break;
      }
      case "usage": {
        usage = isRecord(ev.usage) ? ev.usage : undefined;
        break;
      }
      case "status": {
        if (ev.status === "RUNNING") {
          usage = undefined;
          items.push(
            makeItem(d, "lifecycle", { role: "system", meta: { ...ev, type: "turn.started" } }),
          );
        } else if (ev.status === "FINISHED") {
          items.push(
            makeItem(d, "lifecycle", {
              role: "system",
              meta: {
                ...ev,
                type: "turn.completed",
                usage: usage && {
                  // Codex-style: Cursor's input already includes the cached share.
                  input_tokens: usage.inputTokens,
                  cached_input_tokens: usage.cacheReadTokens,
                  output_tokens: usage.outputTokens,
                },
              },
            }),
          );
        } else if (ev.status === "ERROR" || ev.status === "CANCELLED" || ev.status === "EXPIRED") {
          const status = String(ev.status).toLowerCase();
          items.push(
            makeItem(d, "result", {
              role: "system",
              meta: {
                ...ev,
                type: "cursor_run_error",
                subtype: status,
                isError: true,
                output: asString(ev.message) ?? `cursor run ${status}`,
              },
            }),
          );
        }
        break;
      }
      case "request":
      case "task":
        items.push(makeItem(d, "lifecycle", { role: "system", meta: ev }));
        break;
      default:
        items.push(makeItem(d, "unknown", { role: "system", raw: ev }));
    }
  }

  return items;
}

function dshText(value: unknown, truncated: unknown): string {
  const text = typeof value === "string" ? value : resultBlockText(value);
  return truncated === true ? `${text}\n… [truncated by dsh]` : text;
}

function hasPresentInput(input: unknown): boolean {
  if (input === undefined || input === null) return false;
  if (typeof input === "string") return input.trim().length > 0;
  if (Array.isArray(input)) return input.length > 0;
  if (isRecord(input)) return Object.keys(input).length > 0;
  return true;
}

/** OpenCode 2 raw events that a mirror or an `.ended` part already renders. */
const OPENCODE_V2_COVERED =
  /^session\.(tool\.(input\.(started|delta|ended)|called|progress|success|failed)|(text|reasoning)\.(started|delta))$/;

/** Identity of an OpenCode 2 text or reasoning part, shared by its deltas and end. */
function opencodeV2PartKey(
  ev: Record<string, unknown>,
): { key: string; messageId: string; ordinal: number } | null {
  const type = asString(ev.type);
  const match = type?.match(/^session\.(text|reasoning)\.(started|delta|ended)$/);
  if (!match || !isRecord(ev.data)) return null;
  const messageId = asString(ev.data.assistantMessageID);
  const ordinal = typeof ev.data.ordinal === "number" ? ev.data.ordinal : undefined;
  if (!messageId || ordinal === undefined) return null;
  return { key: `${match[1]}:${messageId}:${ordinal}`, messageId, ordinal };
}

function opencodeToolCallId(part: Record<string, unknown>): string | null {
  const callId = part.callID ?? part.callId ?? part.toolCallId ?? part.id;
  return typeof callId === "string" && callId.length > 0 ? callId : null;
}

function opencodeRichInput(state: Record<string, unknown> | undefined): unknown {
  if (!state) return undefined;
  const input = state.input ?? state.args ?? state.arguments ?? state.parameters;
  return hasPresentInput(input) ? input : undefined;
}

function codexToolName(item: Record<string, unknown>): string {
  if (item.type === "command_execution") return "bash";
  if (item.type === "mcp_tool_call") return `${item.server ?? "mcp"}.${item.tool ?? "unknown"}`;
  if (item.type === "collab_tool_call") return String(item.tool ?? "collaboration");
  return String(item.type ?? "tool");
}

function codexUserMessage(item: Record<string, unknown>): string | undefined {
  if (item.type !== "unknown" || item.originalType !== "userMessage" || !isRecord(item.value)) {
    return undefined;
  }
  const text = resultBlockText(item.value.content);
  return text || undefined;
}

function upsertCodexText(
  items: NormalizedItem[],
  textByItemId: Map<string, NormalizedItem>,
  d: DecodedRecord,
  item: Record<string, unknown>,
  role: LogRole,
  text: string,
  mode: "append" | "replace",
): void {
  const id = asString(item.id);
  const key = id ? codexTextKey(d, id) : undefined;
  const existing = key ? textByItemId.get(key) : undefined;
  if (existing && existing.role === role) {
    if (text) existing.text = mode === "append" ? `${existing.text ?? ""}${text}` : text;
    existing.coveredRecIds = [...new Set([...(existing.coveredRecIds ?? []), d.rec.id])];
    return;
  }
  if (!text) return;

  const normalized = makeItem(d, "text", {
    role,
    text,
    meta: id ? { itemId: id } : undefined,
  });
  items.push(normalized);
  if (key) textByItemId.set(key, normalized);
}

function codexTextKey(d: DecodedRecord, itemId: string): string {
  return `${d.rec.sessionId}:${d.rec.iteration}:${itemId}`;
}

function codexCallInput(item: Record<string, unknown>): unknown {
  if (item.type === "command_execution") {
    const command = Array.isArray(item.command) ? item.command.join(" ") : (item.command ?? "");
    return { command };
  }
  if (item.type === "mcp_tool_call") return item.arguments;
  if (item.type === "collab_tool_call") return codexCollabDetails(item);
  return item;
}

function codexCollabDetails(item: Record<string, unknown>): Record<string, unknown> {
  return {
    prompt: item.prompt ?? null,
    receiver_thread_ids: item.receiver_thread_ids ?? [],
    agents_states: item.agents_states ?? {},
    status: item.status,
  };
}

function upsertCodexToolCall(
  items: NormalizedItem[],
  toolCallById: Map<string, NormalizedItem>,
  d: DecodedRecord,
  item: Record<string, unknown>,
) {
  const id = String(item.id ?? "");
  const existing = id ? toolCallById.get(id) : undefined;
  if (existing?.tool) {
    existing.tool.name = codexToolName(item);
    existing.tool.input = codexCallInput(item);
    return;
  }

  const normalized = makeItem(d, "tool_call", {
    role: "assistant",
    tool: { id, name: codexToolName(item), input: codexCallInput(item) },
  });
  items.push(normalized);
  if (id) toolCallById.set(id, normalized);
}

function upsertCodexUnknown(
  items: NormalizedItem[],
  unknownById: Map<string, NormalizedItem>,
  d: DecodedRecord,
  ev: Record<string, unknown>,
  item: Record<string, unknown> | undefined,
  status: "running" | "completed" | "failed",
): void {
  const id = item ? asString(item.id) : undefined;
  const key = id ? codexTextKey(d, id) : undefined;
  const existing = key ? unknownById.get(key) : undefined;
  if (existing) {
    existing.raw = ev;
    existing.status = status;
    if (status !== "running") existing.durationMs = Math.max(0, d.t - existing.t);
    existing.coveredRecIds = [...new Set([...(existing.coveredRecIds ?? []), d.rec.id])];
    return;
  }

  const normalized = makeItem(d, "unknown", { role: "system", raw: ev, status });
  items.push(normalized);
  if (key) unknownById.set(key, normalized);
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// Claude `message.usage`: input_tokens excludes cache reads and writes.
function anthropicCallUsage(
  message: Record<string, unknown>,
  callId: string,
  parentToolUseId: string | undefined,
): CallUsage | undefined {
  const usage = isRecord(message.usage) ? message.usage : undefined;
  if (typeof usage?.input_tokens !== "number") return undefined;
  const uncached = tokenCount(usage.input_tokens);
  const read = tokenCount(usage.cache_read_input_tokens);
  const write = tokenCount(usage.cache_creation_input_tokens);
  return {
    callId,
    promptTokens: uncached + read + write,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    uncachedInputTokens: uncached,
    outputTokens: tokenCount(usage.output_tokens),
    sidechain: parentToolUseId !== undefined,
    harness: "claude",
    reportedAt: "start",
  };
}

// Codex `context.updated` carries the last request: input_tokens includes cached.
function codexCallUsage(ev: Record<string, unknown>, callId: string): CallUsage | undefined {
  const usage = isRecord(ev.usage) ? ev.usage : undefined;
  if (typeof usage?.input_tokens !== "number") return undefined;
  const prompt = tokenCount(usage.input_tokens);
  const read = tokenCount(usage.cached_input_tokens);
  const write = tokenCount(usage.cache_write_input_tokens);
  return {
    callId,
    promptTokens: prompt,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    uncachedInputTokens: Math.max(0, prompt - read - write),
    outputTokens: tokenCount(usage.output_tokens),
    reasoningTokens: tokenCount(usage.reasoning_output_tokens),
    sidechain: false,
    harness: "codex",
    reportedAt: "end",
  };
}

// OpenCode `session.step.ended`: tokens.input excludes cache reads and writes.
function opencodeCallUsage(ev: Record<string, unknown>, callId: string): CallUsage | undefined {
  const data = isRecord(ev.data) ? ev.data : undefined;
  const tokens = isRecord(data?.tokens) ? data.tokens : undefined;
  if (typeof tokens?.input !== "number") return undefined;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const uncached = tokenCount(tokens.input);
  const read = tokenCount(cache.read);
  const write = tokenCount(cache.write);
  return {
    callId,
    promptTokens: uncached + read + write,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    uncachedInputTokens: uncached,
    outputTokens: tokenCount(tokens.output),
    reasoningTokens: tokenCount(tokens.reasoning),
    sidechain: false,
    harness: "opencode",
    reportedAt: "end",
  };
}

// The pi adapter's `call_usage` line: input excludes cache reads and writes.
function piCallUsage(ev: Record<string, unknown>, callId: string): CallUsage | undefined {
  const usage = isRecord(ev.usage) ? ev.usage : undefined;
  if (typeof usage?.input !== "number") return undefined;
  const uncached = tokenCount(usage.input);
  const read = tokenCount(usage.cacheRead);
  const write = tokenCount(usage.cacheWrite);
  return {
    callId,
    promptTokens: uncached + read + write,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    uncachedInputTokens: uncached,
    outputTokens: tokenCount(usage.output),
    reasoningTokens: tokenCount(usage.reasoning),
    sidechain: false,
    harness: "pi",
    reportedAt: "start",
  };
}

function emitStderr(
  items: NormalizedItem[],
  d: DecodedRecord,
  event: Record<string, unknown>,
): boolean {
  if (event.type !== "stderr" && event.type !== "raw_stderr") return false;
  const content = asString(event.content) ?? asString(event.message) ?? "";
  items.push(makeItem(d, "text", { role: "system", text: `[stderr] ${content}`.trimEnd() }));
  return true;
}

function roleFromAnthropicEvent(
  ev: Record<string, unknown>,
  message?: Record<string, unknown>,
): LogRole {
  if (ev.type === "assistant" || message?.role === "assistant") return "assistant";
  if (ev.type === "system" || ev.type === "rate_limit_event") return "system";
  return "user";
}

function knownLifecycleType(type: string | undefined): boolean {
  return (
    type === "system" || type === "rate_limit_event" || type === "user" || type === "assistant"
  );
}

function isParseError(value: unknown): value is { _parseError: true; raw: string } {
  return isRecord(value) && value._parseError === true;
}

/**
 * Antigravity native CLI (`agy --output-format stream-json`) NDJSON events:
 * `init`, `step_update` (`agent_response`, `tool`, `subagent`, `user_input`),
 * and `result`.
 */
export function normalizeAntigravity(ordered: DecodedRecord[]): NormalizedItem[] {
  const items: NormalizedItem[] = [];
  const textByStep = new Map<number, string>();
  const startedTools = new Set<string>();

  for (const d of ordered) {
    const ev = d.event;
    if (isParseError(ev)) {
      items.push(makeItem(d, "parse_error", { raw: { raw: ev.raw } }));
      continue;
    }
    if (!isRecord(ev)) {
      items.push(makeItem(d, "unknown", { raw: ev }));
      continue;
    }
    if (emitStderr(items, d, ev)) continue;

    if (ev.event === "init") {
      const init = isRecord(ev.init) ? ev.init : undefined;
      items.push(
        makeItem(d, "lifecycle", {
          role: "system",
          meta: {
            subtype: "init",
            ...(init?.model ? { model: String(init.model) } : {}),
            ...(ev.conversation_id ? { session_id: String(ev.conversation_id) } : {}),
          },
          raw: ev,
        }),
      );
      continue;
    }

    if (ev.event === "step_update" && isRecord(ev.step_update)) {
      const step = ev.step_update;
      const stepIndex = typeof step.step_index === "number" ? step.step_index : 0;
      const stepType = asString(step.step_type);
      const state = asString(step.state);

      if (stepType === "agent_response") {
        const delta = asString(step.text_delta);
        if (delta) {
          textByStep.set(stepIndex, (textByStep.get(stepIndex) ?? "") + delta);
        }
        if (state === "DONE") {
          const text = textByStep.get(stepIndex)?.trim();
          textByStep.delete(stepIndex);
          const usage = isRecord(step.usage) ? step.usage : undefined;
          const callUsage: CallUsage | undefined =
            usage && typeof usage.input_tokens === "number"
              ? {
                  callId: `agy-step-${stepIndex}`,
                  promptTokens:
                    tokenCount(usage.input_tokens) + tokenCount(usage.cache_read_tokens),
                  cacheReadTokens: tokenCount(usage.cache_read_tokens),
                  cacheWriteTokens: 0,
                  uncachedInputTokens: tokenCount(usage.input_tokens),
                  outputTokens: tokenCount(usage.output_tokens),
                  reasoningTokens: tokenCount(usage.thinking_tokens),
                  sidechain: false,
                  harness: "antigravity",
                  reportedAt: "end",
                }
              : undefined;
          if (text) {
            items.push(
              makeItem(d, "text", {
                role: "assistant",
                text,
              }),
            );
          }
          if (callUsage) {
            items.push(
              makeItem(d, "call_usage", {
                role: "assistant",
                usage: callUsage,
              }),
            );
          }
        }
        continue;
      }

      if (stepType === "tool") {
        const toolCallId = `agy-step-${stepIndex}`;
        const toolInfo = isRecord(step.tool_info) ? step.tool_info : undefined;
        const input = isRecord(toolInfo?.parameters) ? toolInfo.parameters : {};
        const rawToolName = asString(step.tool_name) ?? asString(toolInfo?.name) ?? "tool";
        let toolName = rawToolName;
        if (rawToolName === "call_mcp_tool") {
          const server = asString(input.ServerName) ?? asString(input.server_name);
          const name = asString(input.ToolName) ?? asString(input.tool_name);
          if (server && name) toolName = `mcp__${server}__${name}`;
        }

        if (state === "ACTIVE") {
          if (!startedTools.has(toolCallId)) {
            startedTools.add(toolCallId);
            items.push(
              makeItem(d, "tool_call", {
                role: "assistant",
                tool: { id: toolCallId, name: toolName, input },
              }),
            );
          }
          continue;
        }
        if (state === "DONE") {
          if (!startedTools.has(toolCallId)) {
            startedTools.add(toolCallId);
            items.push(
              makeItem(d, "tool_call", {
                role: "assistant",
                tool: { id: toolCallId, name: toolName, input },
              }),
            );
          }
          const isError = Boolean(toolInfo?.error);
          const resultPayload = isError ? toolInfo?.error : toolInfo?.output;
          items.push(
            makeItem(d, "tool_result", {
              role: "user",
              result: {
                id: toolCallId,
                payload: resultPayload ?? "",
                isError,
              },
            }),
          );
        }
        continue;
      }

      if (stepType === "user_input" || stepType === "checkpoint") {
        continue;
      }
      continue;
    }

    if (ev.event === "result" && isRecord(ev.result)) {
      const res = ev.result;
      const status = asString(res.status) ?? "SUCCESS";
      const errText = asString(res.error);
      const isError = status !== "SUCCESS";
      items.push(
        makeItem(d, "result", {
          role: "system",
          meta: {
            subtype: isError ? "error" : "success",
            is_error: isError,
            ...(typeof res.duration_seconds === "number"
              ? { duration_ms: Math.round(res.duration_seconds * 1000) }
              : {}),
            ...(typeof res.num_turns === "number" ? { num_turns: res.num_turns } : {}),
            ...(errText ? { error: errText } : {}),
          },
          raw: ev,
        }),
      );
      continue;
    }

    items.push(makeItem(d, "unknown", { raw: ev }));
  }

  return items;
}
