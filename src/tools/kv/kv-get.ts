import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getKv } from "@/be/db";
import { scrubReservedRead } from "@/kv-reserved-namespaces";
import {
  hasKvViewArgs,
  joinKvPath,
  KV_PATH_MAX_CHARS,
  type KvView,
  type KvViewType,
  kvViewType,
  resolveKvTarget,
  resolveKvView,
  sliceKvTarget,
} from "@/kv-view";
import {
  createToolRegistrar,
  MCP_RESULT_WIRE_LIMIT_BYTES,
  requestExtension,
  type SwarmToolResult,
  swarmToolOutputSchema,
  swarmToolResultBytes,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { type KvEntry, KvKeySchema, KvNamespaceSchema, KvValueTypeSchema } from "@/types";
import { kvReadAuthError } from "./kv-read-auth";
import { resolveNamespace } from "./resolve-namespace";

// Loose, format-pin-free mirror of KvEntrySchema for MCP output validation.
const kvEntryOutputSchema = z.looseObject({
  namespace: z.string().optional(),
  key: z.string().optional(),
  value: z.unknown().optional(),
  valueType: KvValueTypeSchema.optional(),
  expiresAt: z.number().int().nullable().optional(),
  createdAt: z.number().int().optional(),
  updatedAt: z.number().int().optional(),
});

function renderKvEntry(entry: {
  value: unknown;
  valueType: string;
  expiresAt: number | null;
}): string {
  const valueText =
    typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value, null, 2);
  const expiry = entry.expiresAt ? ` (expires ${new Date(entry.expiresAt).toISOString()})` : "";
  return `value (${entry.valueType}): ${valueText}${expiry}`;
}

type KvOversizedEntry = {
  offset: number;
  narrowPath: string | null;
  type: KvViewType;
  bytes: number;
  resumeOffset: number | null;
};

type KvBoundedView = KvView & {
  oversized?: KvOversizedEntry;
};

const kvOversizedEntryOutputSchema = z.looseObject({
  offset: z.number(),
  narrowPath: z.string().nullable(),
  type: z.string(),
  bytes: z.number(),
  resumeOffset: z.number().nullable(),
});

const kvViewOutputSchema = z.looseObject({
  path: z.string().optional(),
  type: z.string().optional(),
  total: z.number().optional(),
  offset: z.number().optional(),
  returned: z.number().optional(),
  nextOffset: z.number().nullable().optional(),
  oversized: kvOversizedEntryOutputSchema.optional(),
});

function describeView(view: KvView, compact = false): string {
  const target = view.path ? (compact ? "requested path" : `"${view.path}"`) : "the value";
  if (view.total === undefined) return `${target} (${view.type})`;
  const unit =
    view.type === "array" ? "items" : view.type === "object" ? "keys" : "chars (JSON-encoded)";
  const offset = view.offset ?? 0;
  return `${target} ${unit} ${offset}..${offset + (view.returned ?? 0)} of ${view.total}`;
}

/**
 * A targeted read shrunk to the per-channel MCP budget. kv-get is spill-exempt,
 * so the tool bounds its own views: the page shrinks (binary search on items,
 * keys, or chars) and `view.nextOffset` says where to resume.
 */
function boundedView(
  entry: KvEntry,
  agentId: string | undefined,
  args: { path?: string; offset?: number; limit?: number },
): SwarmToolResult {
  const { namespace, key } = entry;
  const failed = (error: string) => toolErr(error, { data: { yourAgentId: agentId, namespace } });
  // Validates path and offset/limit applicability; the page itself is sized below.
  const checked = resolveKvView(entry.value, args);
  if (!checked.ok) return failed(checked.error);
  const target = resolveKvTarget(entry.value, args.path ?? "");
  if (!target.ok) return failed(target.error);

  const { value: _value, ...meta } = entry;
  // Strings go out JSON-encoded too: the wire composer trims `details`, which
  // would drop a slice's edge whitespace and erase a whitespace-only slice.
  const render = (value: unknown, view: KvBoundedView, compact = false) =>
    toolOk(
      compact
        ? `Read ${describeView(view, true)}.`
        : `Read ${describeView(view)} from "${key}" in "${namespace}".`,
      {
        details: JSON.stringify(value),
        data: { yourAgentId: agentId, namespace, entry: meta, view },
      },
    );
  const fitsResult = (result: SwarmToolResult) =>
    swarmToolResultBytes(result) <= MCP_RESULT_WIRE_LIMIT_BYTES;
  const baseView = checked.view;
  if (baseView.total === undefined) {
    const full = render(checked.value, baseView);
    return fitsResult(full) ? full : render(checked.value, baseView, true);
  }

  const offset = baseView.offset ?? 0;
  const total = baseView.total;
  const wanted = Math.min(args.limit ?? total, Math.max(0, total - offset));

  // A shrunk page carries its note, so the note is part of what gets sized.
  const page = (count: number, compact = false) => {
    const sliced = sliceKvTarget(target.value, offset, count);
    const result = render(
      sliced?.value,
      {
        ...baseView,
        returned: sliced?.returned ?? 0,
        nextOffset: sliced?.nextOffset ?? null,
      },
      compact,
    );
    if (count >= wanted) return result;
    const note = ` Page shrunk to fit the ${MCP_RESULT_WIRE_LIMIT_BYTES}-byte cap; continue at view.nextOffset.`;
    return { ...result, message: `${result.message}${note}` };
  };

  // When a single entry alone exceeds the wire cap, stop pagination (nextOffset: null)
  // rather than pointing back to the same offset, and surface recovery in both
  // structured and text channels while keeping every fallback within the byte cap.
  const oversizedPage = () => {
    const sliced = sliceKvTarget(target.value, offset, 0);
    let firstKey: string | undefined;
    let itemValue: unknown;
    let itemBytes: number;
    let step = 1;
    if (baseView.type === "array") {
      firstKey = String(offset);
      itemValue = (target.value as unknown[])[offset];
      itemBytes = Buffer.byteLength(JSON.stringify(itemValue) ?? "", "utf8");
    } else if (baseView.type === "object") {
      firstKey = Object.keys(target.value as object)[offset];
      itemValue =
        firstKey === undefined ? undefined : (target.value as Record<string, unknown>)[firstKey];
      itemBytes =
        firstKey === undefined
          ? 0
          : Buffer.byteLength(JSON.stringify({ [firstKey]: itemValue }) ?? "", "utf8");
    } else {
      const firstUnit = sliceKvTarget(target.value, offset, 1);
      itemValue = firstUnit?.value ?? "";
      itemBytes = Buffer.byteLength(JSON.stringify(itemValue) ?? "", "utf8");
      step = firstUnit?.returned || 1;
    }
    // An empty key or an over-long path cannot be passed back as `path`.
    const childSegment =
      firstKey === undefined || firstKey === "" ? undefined : joinKvPath([firstKey]);
    const firstPath =
      childSegment === undefined
        ? undefined
        : baseView.path
          ? `${baseView.path}.${childSegment}`
          : childSegment;
    const narrowPath =
      firstPath !== undefined && firstPath.length <= KV_PATH_MAX_CHARS ? firstPath : null;
    const resumeOffset = offset + step < total ? offset + step : null;
    const makeView = (resolvedNarrowPath: string | null): KvBoundedView => ({
      ...baseView,
      returned: 0,
      nextOffset: null,
      oversized: {
        offset,
        narrowPath: resolvedNarrowPath,
        type: kvViewType(itemValue),
        bytes: itemBytes,
        resumeOffset,
      },
    });
    const resumeClause =
      resumeOffset !== null ? `, or resume remaining entries at offset ${resumeOffset}` : "";
    const withNote = (view: KvBoundedView, note: string, compact = false) => {
      const base = render(sliced?.value, view, compact);
      return { ...base, message: `${base.message}${note}` };
    };
    const overCap = ` The entry at offset ${offset} alone exceeds the ${MCP_RESULT_WIRE_LIMIT_BYTES}-byte cap (${itemBytes} bytes)`;
    const unaddressableNote = `${overCap} and cannot be addressed by a narrower path; read it with ctx.swarm.kv_get or unbounded kv-get${resumeClause}.`;
    const candidates: SwarmToolResult[] = [];
    if (narrowPath !== null) {
      const fullView = makeView(narrowPath);
      const narrowNote = `${overCap}; narrow the path to "${narrowPath}"${resumeClause}.`;
      candidates.push(withNote(fullView, narrowNote, false));
      candidates.push(withNote(fullView, narrowNote, true));
      if (baseView.path && childSegment !== undefined) {
        candidates.push(
          withNote(
            fullView,
            `${overCap}; narrow the requested path by appending ".${childSegment}"${resumeClause}.`,
            true,
          ),
        );
      }
      candidates.push(
        withNote(
          fullView,
          `${overCap}; the narrower path is too large to inline here; read it with ctx.swarm.kv_get or unbounded kv-get${resumeClause}.`,
          true,
        ),
      );
      const droppedView = makeView(null);
      if (baseView.path && childSegment !== undefined) {
        candidates.push(
          withNote(
            droppedView,
            `${overCap}; narrow the requested path by appending ".${childSegment}", or read it with ctx.swarm.kv_get or unbounded kv-get${resumeClause}.`,
            true,
          ),
        );
      }
      candidates.push(withNote(droppedView, unaddressableNote, true));
    } else {
      const unaddressableView = makeView(null);
      candidates.push(withNote(unaddressableView, unaddressableNote, false));
      candidates.push(withNote(unaddressableView, unaddressableNote, true));
    }
    return candidates.find(fitsResult) ?? candidates[candidates.length - 1]!;
  };

  const fitPage = (compact: boolean): SwarmToolResult | null => {
    const full = page(wanted, compact);
    if (fitsResult(full)) return full;
    let low = 0;
    let high = wanted - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fitsResult(page(mid, compact))) low = mid;
      else high = mid - 1;
    }
    return low > 0 ? page(low, compact) : null;
  };

  if (wanted === 0) {
    const empty = page(0, false);
    return fitsResult(empty) ? empty : page(0, true);
  }
  return fitPage(false) ?? fitPage(true) ?? oversizedPage();
}

export const registerKvGetTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "kv-get",
    {
      title: "KV Get",
      description:
        "Read a key from the swarm KV store. Returns the entry or null if missing/expired. Namespace defaults to your current context (Slack thread / PR / Linear issue when invoked from a task; otherwise your agent scratchpad). Without path/offset/limit the whole value comes back unbounded. With any of them you get a bounded view (≤10KB per channel): `path` is a dot path into a JSON value (string entries holding JSON, such as spilled tool results, count as JSON; numeric segments index arrays, e.g. `outcome.data.rows` or `rows.3`; escape a dot inside a key as `\\.`), and `offset`/`limit` page the array items, object keys, or string characters found there. The result's `view.nextOffset` says where the next page starts, or `null` at the end or when one entry alone exceeds the cap (in that case `view.oversized` gives `narrowPath` and `resumeOffset`).",
      annotations: { readOnlyHint: true },

      inputSchema: z.object({
        key: KvKeySchema.describe("KV key (≤512 chars, [a-zA-Z0-9._:/-])."),
        namespace: KvNamespaceSchema.optional().describe(
          "Optional explicit namespace. Defaults to the caller's contextKey.",
        ),
        path: z
          .string()
          .max(KV_PATH_MAX_CHARS)
          .optional()
          .describe(
            'Dot path into the JSON value, e.g. "outcome.data.rows" or "rows.3". "" is the whole value. A dot inside a key is escaped as "\\.".',
          ),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("First array item / object key / string char to return. Default 0."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Max items / keys / chars to return; the page also shrinks to fit the cap."),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        namespace: z.string().optional(),
        entry: kvEntryOutputSchema.nullable().optional(),
        view: kvViewOutputSchema.optional(),
      }),
    },
    async ({ key, namespace, path, offset, limit }, requestInfo) => {
      const resolved = await resolveNamespace(namespace, requestInfo);
      if ("error" in resolved) {
        return toolErr(resolved.error, { data: { yourAgentId: requestInfo.agentId } });
      }
      const authErr = await kvReadAuthError(resolved.namespace, {
        agentId: requestInfo.agentId,
        extension: requestExtension(requestInfo),
      });
      if (authErr) {
        return toolErr(authErr, {
          data: {
            yourAgentId: requestInfo.agentId,
            namespace: resolved.namespace,
            code: "forbidden",
          },
        });
      }

      // kv-get is exempt from the ctx-control spill (see CTX_CONTROL_EXEMPT_TOOLS):
      // it is the retrieval path for spilled values. Without view args oversized
      // entries go out whole and the harness applies its own truncation; with
      // path/offset/limit the tool bounds the page itself.
      const entry = await getKv(resolved.namespace, key);
      if (entry) entry.value = scrubReservedRead(resolved.namespace, entry.value);
      if (entry && hasKvViewArgs({ path, offset, limit })) {
        return boundedView(entry, requestInfo.agentId, { path, offset, limit });
      }
      return toolOk(
        entry
          ? `Found "${key}" in "${resolved.namespace}".`
          : `No entry for "${key}" in "${resolved.namespace}".`,
        {
          details: entry ? renderKvEntry(entry) : undefined,
          data: {
            yourAgentId: requestInfo.agentId,
            namespace: resolved.namespace,
            entry: entry ?? null,
          },
        },
      );
    },
  );
};
