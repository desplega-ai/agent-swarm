import { z } from "zod";
import { parseLiteLLMModelInfo } from "./litellm-model-info";
import type { ModelLimits } from "./provider-model-limits";

/** Relative to the inference base: strip ONLY a terminal /v1, retain all other prefixes. */
export function metadataUrl(baseURL: string): string {
  const url = new URL(baseURL);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid discovery base URL");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/model/info`;
  return url.href;
}

const tokens = z.int().positive().optional();
const policy = z.strictObject({ input: tokens, output: tokens, context: tokens });
const settings = z.strictObject({
  mode: z.enum(["off", "litellm"]),
  baseURL: z.string().refine(metadataUrl),
  semantics: z.enum(["conservative", "input-plus-output"]).optional(),
  limits: z
    .record(z.string(), policy)
    .refine((v) => Object.keys(v).length <= 256)
    .optional(),
});
const providers = z
  .record(z.string().regex(/^[a-z0-9-]+$/), settings)
  .refine((v) => Object.keys(v).length <= 32);
const invalidConfig = "Invalid PROVIDER_MODEL_DISCOVERY configuration";

export function parseDiscoveryConfig(raw?: string): z.infer<typeof providers> {
  if (!raw?.trim()) return {};
  try {
    if (raw.length <= 65536) return providers.parse(JSON.parse(raw));
  } catch {
    /* Never echo provider configuration. */
  }
  throw new Error(invalidConfig);
}

export function validateDiscoveryConfig(raw: unknown): string | null {
  if (typeof raw !== "string") return invalidConfig;
  try {
    parseDiscoveryConfig(raw);
    return null;
  } catch {
    return invalidConfig;
  }
}

type Route = { baseURL: string; key: string; modelId: string; timeoutMs?: number };
type Result = { limits?: ModelLimits; observedAt?: number; diagnostic?: string };
const maxBytes = 1024 * 1024;

/** One bounded request per session. Never retain responses or format transport errors. */
export async function discoverProviderModel(route: Route, fetchImpl = fetch): Promise<Result> {
  const { key, modelId } = route;
  if (!key.trim() || /[,\r\n]/.test(key)) return { diagnostic: "invalid-route" };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let diagnostic = "invalid-route";
  async function request(): Promise<Result> {
    const url = metadataUrl(route.baseURL);
    diagnostic = "unavailable";
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: abort.signal,
    });
    if (!response.ok) {
      const { status } = response;
      if (status === 401 || status === 403) return { diagnostic: "access-denied" };
      if (status === 404 || status === 405) return { diagnostic: "unsupported" };
      return { diagnostic };
    }
    if (!response.body || Number(response.headers.get("content-length")) > maxBytes)
      return { diagnostic: "invalid-metadata" };
    const decoder = new TextDecoder();
    let size = 0,
      text = "";
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) return { diagnostic: "invalid-metadata" };
      text += decoder.decode(chunk, { stream: true });
    }
    diagnostic = "invalid-metadata";
    const limits = parseLiteLLMModelInfo(JSON.parse(text + decoder.decode()), modelId);
    return limits ? { limits, observedAt: Date.now() } : { diagnostic: "alias-unknown" };
  }
  try {
    const timeout = new Promise<Result>((resolve) => {
      timer = setTimeout(() => resolve({ diagnostic: "unavailable" }), route.timeoutMs ?? 5000);
    });
    return await Promise.race([request(), timeout]);
  } catch {
    return { diagnostic };
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}
