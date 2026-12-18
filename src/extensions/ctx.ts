import type { SwarmSdk } from "swarm-sdk";
import { insertExtensionRun } from "../be/extensions/db";
import { InProcessToolInvocationError, invokeToolInProcess } from "../http/mcp-bridge";
import { SDK_TOOL_NAME_MAP } from "../scripts-runtime/sdk-allowlist";
import { SwarmConfig } from "../scripts-runtime/swarm-config";
import { createSwarmSdk } from "../scripts-runtime/swarm-sdk";
import { SwarmToolError } from "../scripts-runtime/swarm-tool-error";
import { getApiKey } from "../utils/api-key";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { ApiCtx, ExtensionLogger, ExtensionState, SwarmEventMap } from "./contract";
import {
  ExtensionAbortedError,
  type ExtensionDenialRecorder,
  getExtensionBridgeToken,
  isRegistered,
} from "./dispatcher";
import { getExtensionLoopbackBaseUrl } from "./lifecycle";
import type { LoadedExtension } from "./loader";

type WireToolResult = {
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function wireResult(value: unknown): WireToolResult {
  if (!value || typeof value !== "object") return {};
  return value as WireToolResult;
}

/*
 * Denials. A hook can catch a denied call, or ignore a `ctx.swarm` result whose `success` is
 * false, and then return normally. The run log must still show the denial, so the ctx reports
 * each denied operation to the dispatcher, which records it in its own run row. Recording only:
 * the run keeps its result and no failure is counted until PR 6a. Only the operation name is
 * reported, never arguments or values. A denial is a structured signal, never message text:
 * - a `ctx.swarm` result with HTTP status 401 or 403 (most SDK methods return the status and
 *   do not throw), or a `SwarmToolError` with code `permission` or `not_exposed` (the methods
 *   that throw, and the SDK allowlist);
 * - a `ctx.swarm` or `ctx.state` tool refusal with `code: "forbidden"`: the KV auth checks and
 *   the tools that refuse every extension set it;
 * - a 401 or 403 from the in-process bridge.
 * Today the `ext:` agent has Lead equivalence, so these come from operator-only routes, reserved
 * or private KV namespaces, the SDK allowlist and the tools that refuse extensions. PR 6a adds
 * the grant check, which answers 403 and reaches this path unchanged.
 */
function isDeniedStatus(status: unknown): boolean {
  return status === 401 || status === 403;
}

function isDeniedResult(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const result = value as { success?: unknown; status?: unknown; data?: unknown };
  if (result.success !== false) return false;
  const data =
    result.data && typeof result.data === "object" ? (result.data as { code?: unknown }) : {};
  return isDeniedStatus(result.status) || data.code === "forbidden";
}

function isDeniedError(error: unknown): boolean {
  if (error instanceof InProcessToolInvocationError) return isDeniedStatus(error.status);
  return SwarmToolError.is(error) && (error.code === "permission" || error.code === "not_exposed");
}

/** The MCP tool behind an SDK method, or the method itself for a REST-only one. */
function sdkOperation(method: string): string {
  return (SDK_TOOL_NAME_MAP as Record<string, string>)[method] ?? method;
}

async function callExtensionTool(
  loaded: LoadedExtension,
  toolName: string,
  args: unknown,
  onDenial: ExtensionDenialRecorder | undefined,
): Promise<WireToolResult> {
  if (!loaded.record.agentId) throw new Error("Extension agent identity is missing");
  try {
    return wireResult(
      await invokeToolInProcess({
        toolName,
        args,
        agentId: loaded.record.agentId,
        callOrigin: "extension",
      }),
    );
  } catch (error) {
    if (isDeniedError(error)) onDenial?.({ operation: toolName });
    throw error;
  }
}

function prefixedStateKey(loaded: LoadedExtension, key: string): string {
  return `ext:${loaded.record.name}:${key}`;
}

function createExtensionState(
  loaded: LoadedExtension,
  onDenial: ExtensionDenialRecorder | undefined,
): ExtensionState {
  const invoke = async (toolName: string, args: Record<string, unknown>) => {
    const result = await callExtensionTool(loaded, toolName, args, onDenial);
    const data = result.structuredContent ?? {};
    if (result.isError && data.code === "forbidden") onDenial?.({ operation: toolName });
    if (result.isError) throw new Error(String(data.message ?? `${toolName} failed`));
    return data;
  };

  return {
    async get<T>(key: string): Promise<T | null> {
      const data = await invoke(SDK_TOOL_NAME_MAP.kv_get, { key: prefixedStateKey(loaded, key) });
      const entry = data.entry as { value?: T } | null | undefined;
      return entry?.value ?? null;
    },
    async set<T>(key: string, value: T): Promise<void> {
      await invoke(SDK_TOOL_NAME_MAP.kv_set, { key: prefixedStateKey(loaded, key), value });
    },
    async incr(key: string, by = 1): Promise<number> {
      const data = await invoke(SDK_TOOL_NAME_MAP.kv_incr, {
        key: prefixedStateKey(loaded, key),
        by,
      });
      const entry = data.entry as { value?: unknown } | undefined;
      if (typeof entry?.value !== "number") throw new Error("KV increment returned no number");
      return entry.value;
    },
    async del(key: string): Promise<void> {
      await invoke(SDK_TOOL_NAME_MAP.kv_delete, { key: prefixedStateKey(loaded, key) });
    },
  };
}

function logText(message: string, data?: unknown): string {
  let suffix = "";
  if (data !== undefined) {
    try {
      suffix = ` ${typeof data === "string" ? data : JSON.stringify(data)}`;
    } catch {
      suffix = " [unserializable]";
    }
  }
  return scrubSecrets(`${message}${suffix}`);
}

function createExtensionLogger(
  loaded: LoadedExtension,
  eventName: keyof SwarmEventMap,
): ExtensionLogger {
  const prefix = `[extension:${loaded.record.name}]`;
  return {
    debug(message, data) {
      console.debug(prefix, logText(message, data));
    },
    info(message, data) {
      console.info(prefix, logText(message, data));
    },
    warn(message, data) {
      console.warn(prefix, logText(message, data));
    },
    error(message, data) {
      const text = logText(message, data);
      console.error(prefix, text);
      void insertExtensionRun({
        extensionId: loaded.record.id,
        version: loaded.record.activeVersion,
        event: eventName,
        action: "error",
        message: text,
      }).catch((error) => {
        console.error(
          "[extensions] Failed to store extension log:",
          scrubSecrets(error instanceof Error ? error.message : String(error)),
        );
      });
    },
  };
}

export function buildCtx(
  loaded: LoadedExtension,
  eventName: keyof SwarmEventMap,
  signal: AbortSignal,
  onDenial?: ExtensionDenialRecorder,
): ApiCtx {
  const assertActive = () => {
    if (signal.aborted || !isRegistered(loaded.record.id)) throw new ExtensionAbortedError();
  };
  const guard = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, property, receiver) {
        const value = Reflect.get(object, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          assertActive();
          return Reflect.apply(value, object, args);
        };
      },
    });

  // Defer SDK construction until a call, because boot precedes the HTTP listener.
  let sdk: ReturnType<typeof createSwarmSdk> | undefined;
  const getSdk = () => {
    if (!loaded.record.agentId) throw new Error("Extension agent identity is missing");
    sdk ??= createSwarmSdk(
      new SwarmConfig({
        system: {
          apiKey: { value: getApiKey(), isSecret: true },
          agentId: { value: loaded.record.agentId, isSecret: false },
          mcpBaseUrl: { value: getExtensionLoopbackBaseUrl(), isSecret: false },
          extensionToken: { value: getExtensionBridgeToken(), isSecret: true },
        },
        user: {},
      }),
    );
    return sdk;
  };
  const swarmProxy = (room = false): object =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (!room && property === "room") return swarmProxy(true);
          if (typeof property !== "string") return undefined;
          const operation = sdkOperation(room ? `room_${property}` : property);
          return async (...args: unknown[]) => {
            assertActive();
            const target = room ? getSdk().room : getSdk();
            try {
              const result = await Reflect.apply(Reflect.get(target, property), target, args);
              if (isDeniedResult(result)) onDenial?.({ operation });
              return result;
            } catch (error) {
              if (isDeniedError(error)) onDenial?.({ operation });
              throw error;
            }
          };
        },
      },
    );
  return {
    swarm: swarmProxy() as SwarmSdk,
    state: guard(createExtensionState(loaded, onDenial)),
    config: loaded.config,
    log: guard(createExtensionLogger(loaded, eventName)),
    signal,
    event: {
      name: eventName,
      at: new Date().toISOString(),
      extension: { id: loaded.record.id, version: loaded.record.activeVersion },
    },
  };
}
