import { openAICompatibleProvider } from "@desplega/model-catalog";
import type { OpenCode } from "@opencode/sdk";
import { discoverProviderModel, parseDiscoveryConfig } from "../utils/provider-model-discovery";
import {
  type EffectiveModelLimits,
  effectiveModelLimits,
  type ModelLimits,
  positiveTokenLimit,
} from "../utils/provider-model-limits";
import { runtimeCatalogModel, snapshotCatalogRows } from "../utils/runtime-model-catalog";
import type { OpencodeConfig } from "./opencode-adapter";

interface PreparedLimits {
  providerId: string;
  modelId: string;
  limits: Readonly<EffectiveModelLimits>;
  observation: { observedAt?: number; discovered?: ModelLimits };
}

/** Mutate only the selected model after key selection and base URL overrides. */
export async function prepareOpencodeModelLimits(
  opencodeConfig: OpencodeConfig,
  rawSettings: string | undefined,
  splicedKey: { key: string } | undefined,
): Promise<PreparedLimits | undefined> {
  const { model } = opencodeConfig;
  if (!rawSettings || typeof model !== "string") return;
  const slash = model.indexOf("/");
  if (slash <= 0) return;
  const providerId = model.slice(0, slash);
  const modelId = model.slice(slash + 1);
  const settings = parseDiscoveryConfig(rawSettings)[providerId];
  if (settings?.mode !== "litellm") return;
  const provider = opencodeConfig.provider?.[providerId];
  const baseURL = provider?.options?.baseURL;
  if (
    !provider ||
    !splicedKey ||
    typeof baseURL !== "string" ||
    (providerId !== "openrouter" && !openAICompatibleProvider(providerId)) ||
    new URL(baseURL).href.replace(/\/+$/, "") !== new URL(settings.baseURL).href.replace(/\/+$/, "")
  ) {
    console.warn("[opencode] model discovery skipped: no matching resolved credential route");
    return;
  }
  const result = await discoverProviderModel({ baseURL, modelId, key: splicedKey.key });
  const { limits: discovered, diagnostic, observedAt } = result;
  const live = runtimeCatalogModel(providerId, modelId)?.limit;
  const snapshot = snapshotCatalogRows(providerId)[modelId]?.limit;
  const explicit = Object.hasOwn(settings.limits ?? {}, modelId)
    ? settings.limits?.[modelId]
    : undefined;
  const limits = effectiveModelLimits({
    discovered,
    explicit,
    catalog: snapshot ? { ...snapshot, ...live } : live,
    semantics: settings.semantics,
  });
  if (diagnostic)
    console.warn(`[opencode] model discovery: ${diagnostic}; limits source: ${limits.source}`);
  provider.models = {
    ...provider.models,
    [modelId]: {
      ...provider.models?.[modelId],
      limit: { input: limits.input, output: limits.output, context: limits.context },
    },
  };
  return { providerId, modelId, limits, observation: { discovered, observedAt } };
}

/** Require post-activation SDK bounds before creating a session or sending a prompt. */
export async function reconcileOpencodeModelLimits(
  host: Pick<OpenCode.Interface, "plugin" | "model">,
  prepared: PreparedLimits,
  directory: string,
): Promise<Readonly<EffectiveModelLimits>> {
  const { providerId, modelId, limits } = prepared;
  const location = { directory };
  // Inventory can be provisional until the plugin activation batch settles.
  const deadline = Date.now() + 5000;
  const signal = AbortSignal.timeout(5000);
  async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
    do {
      const value = await read();
      if (value !== undefined) return value;
      await Bun.sleep(25);
    } while (Date.now() < deadline);
    throw new Error(`OpenCode ${label} unavailable before model reconciliation`);
  }
  await waitFor(async () => {
    const { data } = await host.plugin.list({ location }, { signal });
    const state = data.find((p) => p.id === "agent-swarm")?.state.status;
    if (state === "failed") throw new Error("OpenCode plugin activation failed");
    return state === "active" ? state : undefined;
  }, "plugin");
  const selected = await waitFor(async () => {
    const { data } = await host.model.list({ location }, { signal });
    return data.find((m) => m.providerID === providerId && m.id === modelId);
  }, "model");
  if (selected.type !== undefined && selected.type !== "chat")
    throw new Error("Discovered model is not a chat model");
  const effective = { ...limits };
  for (const field of ["input", "output", "context"] as const) {
    const bound = limits[field];
    if (!bound) continue; // Ignore SDK defaults for unknown deployment facts.
    const actual = selected.limit[field];
    if (!positiveTokenLimit(actual) || actual > bound)
      throw new Error("OpenCode runtime did not enforce the injected model limits");
    effective[field] = actual;
  }
  return Object.freeze(effective);
}
