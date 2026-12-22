import { SDK_TOOL_NAME_MAP, type SdkNamespaceRegistry } from "@desplega/extensions/script-sdk";
import { ALL_TOOLS } from "../tools/tool-config";
import { SwarmToolError } from "./swarm-tool-error";

export const SDK_ALLOWLIST = Object.keys(SDK_TOOL_NAME_MAP) as Array<
  keyof typeof SDK_TOOL_NAME_MAP
>;

/** Set of MCP tool names (values of SDK_TOOL_NAME_MAP) that scripts may call via the bridge. */
const MCP_TOOL_NAMES: ReadonlySet<string> = new Set<string>(Object.values(SDK_TOOL_NAME_MAP));

/**
 * SDK methods backed by a REST route with no MCP tool, mapped in `bridgeRequestFor`.
 * Scripts only: they are not in SDK_TOOL_NAME_MAP, so the MCP bridge, the workflow
 * capability list and the MCP-tool registration check never see them.
 */
export const REST_ONLY_SDK_METHODS = ["savings_calibrationGet", "savings_calibrationRun"] as const;

/**
 * The SDK methods `bridgeRequestFor` (swarm-sdk.ts) sends to a REST route instead of the
 * MCP bridge. This list routes the call, and the compiler checks it against that switch
 * both ways. The generated script types read it too: these methods take no
 * `SwarmCallOptions`, since only the MCP bridge dedupes by `Idempotency-Key`.
 */
export const REST_ROUTED_SDK_METHODS = [
  "memory_search",
  "memory_get",
  "memory_rate",
  "memory_delete",
  "task_list",
  "task_get",
  "task_cancel",
  "approval_cancel",
  "kv_get",
  "kv_getOrNull",
  "kv_set",
  "kv_delete",
  "kv_del",
  "kv_incr",
  "kv_list",
  "room_get",
  "room_change",
  "room_reset",
  "room_decode",
  "repo_list",
  "schedule_list",
  "schedule_create",
  "schedule_update",
  "schedule_patch",
  "schedule_delete",
  "schedule_runNow",
  "script_search",
  "script_run",
  "savings_calibrationGet",
  "savings_calibrationRun",
  "db_query",
  "swarm_get",
  "agent_info",
  "metrics_get",
  "task_poll",
  "config_get",
  "config_list",
  "config_delete",
  "workflow_list",
  "workflow_get",
  "workflow_listRuns",
  "workflow_getRun",
  "workflow_delete",
  "workflow_create",
  "workflow_update",
  "workflow_patch",
  "workflow_patchNode",
  "workflow_trigger",
  "workflow_retryRun",
  "workflow_cancelRun",
  "prompt_list",
  "prompt_get",
  "prompt_delete",
  "skill_list",
  "skill_get",
  "skill_getFile",
  "skill_search",
  "skill_delete",
  "mcpServer_list",
  "mcpServer_get",
  "mcpServer_delete",
] as const;

export type RestRoutedSdkMethod = (typeof REST_ROUTED_SDK_METHODS)[number];

export function isRestRoutedSdkMethod(name: string): name is RestRoutedSdkMethod {
  return (REST_ROUTED_SDK_METHODS as readonly string[]).includes(name);
}

export function isSdkToolAllowed(name: string): boolean {
  return (
    (SDK_ALLOWLIST as readonly string[]).includes(name) ||
    (REST_ONLY_SDK_METHODS as readonly string[]).includes(name)
  );
}

/** True if `mcpToolName` (e.g. "trigger-workflow") corresponds to an allowlisted SDK method. */
export function isMcpToolAllowedForScripts(mcpToolName: string): boolean {
  return MCP_TOOL_NAMES.has(mcpToolName);
}

export function mcpToolNameForSdkMethod(name: string): string {
  return SDK_TOOL_NAME_MAP[name as keyof typeof SDK_TOOL_NAME_MAP] ?? name;
}

const normalizeToolName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Longest `ctx.swarm.<name>` the name lookups read. Every SDK and MCP tool name
 * is far shorter, so a longer name can match none of them; checking first keeps
 * the host from normalizing or aligning a name of any size the script sends.
 */
const MAX_LOOKUP_NAME_LENGTH = 128;

type ToolNameIndex = {
  /** Each callable SDK method with its normalized spellings: method, MCP tool name, method suffix. */
  methods: Array<{ method: string; forms: string[] }>;
  /** Normalized MCP tool names that are deliberately not exposed to scripts. */
  excluded: ReadonlySet<string>;
};

let toolNameIndex: ToolNameIndex | undefined;

function getToolNameIndex(): ToolNameIndex {
  if (toolNameIndex) return toolNameIndex;
  const methods = [...SDK_ALLOWLIST, ...REST_ONLY_SDK_METHODS].map((method: string) => {
    const suffix = method.slice(method.indexOf("_") + 1);
    const forms = new Set([method, mcpToolNameForSdkMethod(method), suffix].map(normalizeToolName));
    return { method, forms: [...forms] };
  });
  // Every MCP tool is either in SDK_TOOL_NAME_MAP or excluded on purpose
  // (scripts/check-sdk-tool-registration.ts), so the rest of ALL_TOOLS is the exclusion list.
  const excluded = new Set(
    [...ALL_TOOLS].filter((tool) => !MCP_TOOL_NAMES.has(tool)).map(normalizeToolName),
  );
  toolNameIndex = { methods, excluded };
  return toolNameIndex;
}

/** Optimal string alignment distance: edits, with an adjacent swap counted as one. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const row = rows[i] as number[];
      const prev = rows[i - 1] as number[];
      let best = Math.min(
        (prev[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (prev[j - 1] as number) + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, ((rows[i - 2] as number[])[j - 2] as number) + 1);
      }
      row[j] = best;
    }
  }
  return (rows[a.length] as number[])[b.length] as number;
}

const MAX_SUGGESTIONS = 3;

/** Up to three exposed SDK methods whose name is closest to `name` (case, `-` and `_` ignored). */
export function suggestSdkTools(name: string): string[] {
  if (name.length > MAX_LOOKUP_NAME_LENGTH) return [];
  const wanted = normalizeToolName(name);
  if (!wanted) return [];
  const limit = Math.max(1, Math.min(3, Math.floor(wanted.length / 3)));
  const ranked = getToolNameIndex()
    .methods.map(({ method, forms }) => ({
      method,
      // The distance is at least the length difference: skip forms that cannot be within `limit`.
      distance: Math.min(
        ...forms
          .filter((form) => Math.abs(form.length - wanted.length) <= limit)
          .map((form) => editDistance(wanted, form)),
      ),
    }))
    .filter(({ distance }) => distance <= limit)
    .sort((a, b) => a.distance - b.distance || a.method.localeCompare(b.method));
  // A respelling (`db-query`, `dbQuery`) names its method alone.
  const exact = ranked.filter(({ distance }) => distance === 0);
  return (exact.length > 0 ? exact : ranked).slice(0, MAX_SUGGESTIONS).map(({ method }) => method);
}

/**
 * The error for a `ctx.swarm.<name>` call that is not an SDK method: `not_exposed`
 * for a tool kept from scripts on purpose (lifecycle, credentials), else
 * `unknown_tool` with the closest method names. A different spelling of an
 * exposed method (`db-query`, `dbQuery`) is `unknown_tool` and suggests it.
 */
export function unavailableSdkToolError(name: string): SwarmToolError {
  if (
    name.length <= MAX_LOOKUP_NAME_LENGTH &&
    getToolNameIndex().excluded.has(normalizeToolName(name))
  ) {
    return new SwarmToolError(
      `Tool '${name}' is not exposed to scripts (lifecycle/cred tool); use the MCP surface directly if you're an agent`,
      { code: "not_exposed", tool: name },
    );
  }
  const suggestions = suggestSdkTools(name);
  const hint =
    suggestions.length > 0
      ? `Did you mean ${suggestions.map((method) => `ctx.swarm.${method}`).join(", ")}?`
      : "No exposed tool has a similar name.";
  return new SwarmToolError(`Tool '${name}' is not exposed to scripts (unknown tool). ${hint}`, {
    code: "unknown_tool",
    tool: name,
    suggestions,
  });
}

/** ctx keys a namespace may never shadow. */
export const RESERVED_CTX_KEYS: readonly string[] = [
  "swarm",
  "api",
  "mcp",
  "fs",
  "sh",
  "db",
  "stdlib",
  "logger",
  "run",
  "step",
  "config",
  "caller",
];

const NAMESPACE_NAME = /^[a-z][a-zA-Z]*$/;

export function sdkMethodForNamespace(ns: string, method: string): string {
  return `${ns}_${method}`;
}

/** Throws unless every namespace is unreserved, well-named and maps to allowlisted SDK methods. */
export function assertNamespaces(registry: SdkNamespaceRegistry): void {
  for (const [ns, methods] of Object.entries(registry)) {
    if (!NAMESPACE_NAME.test(ns)) throw new Error(`SDK namespace '${ns}' has an invalid name`);
    if (RESERVED_CTX_KEYS.includes(ns)) throw new Error(`SDK namespace '${ns}' is reserved`);
    for (const method of methods) {
      if (!NAMESPACE_NAME.test(method)) {
        throw new Error(`SDK namespace method '${ns}.${method}' has an invalid name`);
      }
      const sdkMethod = sdkMethodForNamespace(ns, method);
      if (!Object.hasOwn(SDK_TOOL_NAME_MAP, sdkMethod)) {
        throw new Error(
          `SDK namespace method '${ns}.${method}' needs '${sdkMethod}' in SDK_TOOL_NAME_MAP`,
        );
      }
    }
  }
}

/** A tool's structured payload as a namespace returns it: throws on a refusal, else drops `success`. */
export function unwrapToolPayload(label: string, payload: unknown, tool = label): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { success, ...rest } = payload as Record<string, unknown>;
  if (success === false) {
    const reason = typeof rest.message === "string" ? rest.message : "tool refused the call";
    throw new SwarmToolError(`${label} failed: ${reason}`, { code: "refused", tool });
  }
  return rest;
}
