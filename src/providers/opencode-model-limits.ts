import { openAICompatibleProvider } from "@desplega/model-catalog";
import type { OpenCode } from "@opencode/sdk";
import { discoverProviderModel, parseDiscoveryConfig } from "../utils/provider-model-discovery";
import {
  type EffectiveModelLimits,
  effectiveModelLimits,
  type ModelLimits,
  positiveTokenLimit,
} from "../utils/provider-model-limits";
import { runtimeCatalogModel } from "../utils/runtime-model-catalog";
import type { OpencodeConfig } from "./opencode-adapter";
import type { ProviderSessionConfig } from "./types";

interface PreparedLimits {
  providerId: string;
  modelId: string;
  limits: Readonly<EffectiveModelLimits>;
  observation: { observedAt?: number; stale?: boolean; discovered?: ModelLimits };
}

/** Mutate only the selected model after key selection and base URL overrides. */
export async function prepareOpencodeModelLimits(
  opencodeConfig: OpencodeConfig,
  config: Pick<ProviderSessionConfig, "model" | "agentId" | "vcsRepo">,
  rawSettings: string | undefined,
  splicedKey: { key: string } | undefined,
): Promise<PreparedLimits | undefined> {
  if (!rawSettings) return;
  const slash = config.model.indexOf("/");
  if (slash <= 0) return;
  const providerId = config.model.slice(0, slash);
  const modelId = config.model.slice(slash + 1);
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
  const discovered = await discoverProviderModel({
    provider: providerId,
    modelId,
    baseURL,
    key: splicedKey.key,
    ttlMs: settings.ttlMs,
    scope: JSON.stringify([config.agentId, config.vcsRepo ?? null]),
  });
  const observation = {
    observedAt: discovered.observedAt,
    stale: discovered.stale,
    discovered: discovered.limits,
  };
  const explicit = Object.hasOwn(settings.limits ?? {}, modelId)
    ? settings.limits?.[modelId]
    : undefined;
  const limits = effectiveModelLimits({
    discovered: discovered.limits,
    explicit,
    catalog: runtimeCatalogModel(providerId, modelId)?.limit,
    semantics: settings.semantics,
  });
  // Safe, selected-model facts only. No endpoint, credential, fingerprint,
  // model inventory or untrusted response/error text crosses this boundary.
  if (discovered.diagnostic)
    console.warn(
      `[opencode] model discovery: ${discovered.diagnostic}${discovered.stale ? " (stale facts)" : ""}; limits source: ${limits.source}`,
    );
  provider.models = {
    ...provider.models,
    [modelId]: {
      ...provider.models?.[modelId],
      limit: { input: limits.input, output: limits.output, context: limits.context },
    },
  };
  return { providerId, modelId, limits, observation };
}

/** Require post-activation SDK bounds before creating a session or sending a prompt. */
export async function reconcileOpencodeModelLimits(
  host: Pick<OpenCode.Interface, "plugin" | "model">,
  prepared: PreparedLimits,
  directory: string,
): Promise<Readonly<EffectiveModelLimits>> {
  const { providerId, modelId, limits } = prepared;
  const location = { directory };
  // Pinned SDK 2.6.7: model.list returns the post-transform model facts.
  // An unexpectedly higher/missing enforced bound cannot be fixed by a
  // different gauge. Refuse before any prompt; smaller runtime limits win.
  const deadline = Date.now() + 5000;
  // model.list can expose provisional models before config transforms.
  // Plugin inventory is published only after the activation batch settles.
  let activated = false;
  do {
    const plugins = await host.plugin.list(
      { location },
      { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) },
    );
    const swarmPlugin = plugins.data.find((plugin) => plugin.id === "agent-swarm");
    if (swarmPlugin?.state.status === "failed")
      throw new Error("OpenCode plugin activation failed before model reconciliation");
    activated = swarmPlugin?.state.status === "active";
    if (!activated) await Bun.sleep(25);
  } while (!activated && Date.now() < deadline);
  if (!activated)
    throw new Error("OpenCode plugin activation timed out before model reconciliation");
  let selected:
    | Awaited<ReturnType<OpenCode.Interface["model"]["list"]>>["data"][number]
    | undefined;
  do {
    const models = await host.model.list(
      { location },
      { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) },
    );
    selected = models.data.find((model) => model.providerID === providerId && model.id === modelId);
    if (selected || Date.now() >= deadline) break;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  if (!selected || (selected.type !== undefined && selected.type !== "chat"))
    throw new Error("Discovered model is unavailable in OpenCode runtime");
  const runtime = selected.limit;
  for (const field of ["input", "output", "context"] as const) {
    const bound = limits[field];
    if (bound && (!positiveTokenLimit(runtime[field]) || runtime[field] > bound)) {
      throw new Error("OpenCode runtime did not enforce the injected model limits");
    }
  }
  // Only reconcile fields with established facts. An uncovered deployment
  // bound must not return as 'discovered' via SDK catalog/default inheritance.
  return Object.freeze({
    ...limits,
    context: runtime.context,
    ...(limits.input ? { input: runtime.input } : {}),
    ...(limits.output ? { output: runtime.output } : {}),
  });
}
