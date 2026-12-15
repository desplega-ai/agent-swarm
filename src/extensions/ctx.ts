import type { SwarmSdk } from "swarm-sdk";
import { insertExtensionRun } from "../be/extensions/db";
import { invokeToolInProcess } from "../http/mcp-bridge";
import { SDK_TOOL_NAME_MAP } from "../scripts-runtime/sdk-allowlist";
import { SwarmConfig } from "../scripts-runtime/swarm-config";
import { createSwarmSdk } from "../scripts-runtime/swarm-sdk";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { ApiCtx, ExtensionLogger, ExtensionState, SwarmEventMap } from "./contract";
import { ExtensionAbortedError, listRegistered } from "./dispatcher";
import { acquireExtensionCredential } from "./identity";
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

async function callExtensionTool(
  loaded: LoadedExtension,
  toolName: string,
  args?: unknown,
): Promise<WireToolResult> {
  return wireResult(
    await invokeToolInProcess({
      toolName,
      args,
      extension: { extensionId: loaded.record.id, version: loaded.record.activeVersion },
      callOrigin: "extension",
    }),
  );
}

function prefixedStateKey(loaded: LoadedExtension, key: string): string {
  return `ext:${loaded.record.name}:${key}`;
}

function createExtensionState(loaded: LoadedExtension): ExtensionState {
  const invoke = async (toolName: string, args: Record<string, unknown>) => {
    const result = await callExtensionTool(loaded, toolName, args);
    const data = result.structuredContent ?? {};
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
): ApiCtx {
  const assertActive = () => {
    if (signal.aborted || !listRegistered().includes(loaded)) throw new ExtensionAbortedError();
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

  let credentialPromise: ReturnType<typeof acquireExtensionCredential> | undefined;
  let sdkPromise: Promise<{ sdk: ReturnType<typeof createSwarmSdk> }> | undefined;
  signal.addEventListener(
    "abort",
    () => {
      void credentialPromise?.then((credential) => credential.release()).catch(() => {});
    },
    { once: true },
  );
  // Defer issuance until the first SDK call and share it across this invocation.
  const getSdk = () => {
    assertActive();
    sdkPromise ??= (async () => {
      credentialPromise = acquireExtensionCredential({
        extensionId: loaded.record.id,
        version: loaded.record.activeVersion,
      });
      const credential = await credentialPromise;
      try {
        assertActive();
        const sdk = createSwarmSdk(
          new SwarmConfig({
            system: {
              apiKey: { value: credential.apiKey, isSecret: true },
              agentId: { value: "", isSecret: false },
              mcpBaseUrl: { value: getExtensionLoopbackBaseUrl(), isSecret: false },
            },
            user: {},
          }),
          { signal },
        );
        // The SDK proxy exposes every property as a tool, including Promise's `then`.
        return { sdk };
      } catch (error) {
        await credential.release();
        throw error;
      }
    })();
    return sdkPromise;
  };
  const withSdk = async (call: (sdk: ReturnType<typeof createSwarmSdk>) => Promise<unknown>) => {
    const { sdk } = await getSdk();
    assertActive();
    return await call(sdk);
  };
  const swarmProxy = (room = false): object =>
    new Proxy(
      {},
      {
        get(_target, property) {
          if (!room && property === "room") return swarmProxy(true);
          if (typeof property !== "string") return undefined;
          return async (...args: unknown[]) => {
            assertActive();
            return await withSdk(async (sdk) => {
              const target = room ? sdk.room : sdk;
              return await Reflect.apply(Reflect.get(target, property), target, args);
            });
          };
        },
      },
    );
  return {
    swarm: swarmProxy() as SwarmSdk,
    state: guard(createExtensionState(loaded)),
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
