/**
 * Client of the remote extension registry (contract: `@desplega/extensions/registry`).
 *
 * Every request passes the SSRF guard, ends after 10 s, reads at most 5 MB and 50,000 JSON values,
 * and its answer must match the contract schema. The API calls the registry only while it answers a registry route
 * or a registry install, never at boot, so a registry that is down breaks nothing else.
 */
import {
  REGISTRY_DEFAULT_URL,
  type RegistryExtensionDetail,
  RegistryExtensionDetailSchema,
  RegistryExtensionListResponseSchema,
  type RegistryExtensionSummary,
  type RegistryExtensionVersionResponse,
  RegistryExtensionVersionResponseSchema,
  type RegistryListExtensionsQuery,
} from "@desplega/extensions/registry";
import type { z } from "zod";
import { publicEndpointSsrfOptions } from "../oauth/mcp-wrapper";
import { createSsrfGuardedFetch } from "../utils/egress-guard";
import { scrubSecrets } from "../utils/secret-scrubber";

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_JSON_VALUES = 50_000;

export class ExtensionRegistryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 503,
  ) {
    super(message);
    this.name = "ExtensionRegistryError";
  }
}

/** The registry origin without a trailing slash. Null when `EXTENSION_REGISTRY_URL` is empty (off). */
function registryUrl(): string | null {
  const url = process.env.EXTENSION_REGISTRY_URL ?? REGISTRY_DEFAULT_URL;
  return url.trim().replace(/\/+$/, "") || null;
}

/** Whether extensions of the registry come from the public one of Agent Swarm. */
export function usesPublicRegistry(): boolean {
  return registryUrl() === REGISTRY_DEFAULT_URL.replace(/\/+$/, "");
}

async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("its answer is larger than 5 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The schema check builds several error objects for each invalid value in one synchronous step.
 * Without this limit, a small compressed answer blocks the API and takes gigabytes of memory.
 */
function assertFewValues(answer: unknown): void {
  const values = [answer];
  // The loop also visits the values that it appends.
  for (const value of values) {
    if (typeof value !== "object" || value === null) continue;
    for (const child of Object.values(value)) {
      if (values.push(child) > MAX_JSON_VALUES) throw new Error("its answer holds too many values");
    }
  }
}

async function request<T>(
  base: string,
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
): Promise<T> {
  const url = `${base}/v1/extensions${path}`;
  const response = await createSsrfGuardedFetch(publicEndpointSsrfOptions())(url, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    // The list always exists: a 404 for it means that no registry runs at this URL.
    if (response.status === 404 && path.startsWith("/")) {
      throw new ExtensionRegistryError(
        "registry_extension_not_found",
        "The extension registry does not have this extension or version.",
        404,
      );
    }
    throw new Error(`it answered ${response.status}`);
  }
  const answer: unknown = JSON.parse(await readText(response));
  assertFewValues(answer);
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join(".") || "answer";
    throw new Error(`its answer does not match the contract (${field}: ${issue?.message})`);
  }
  return parsed.data;
}

async function registryGet<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const base = registryUrl();
  if (!base) {
    throw new ExtensionRegistryError(
      "registry_disabled",
      "The extension registry is turned off: EXTENSION_REGISTRY_URL is empty.",
    );
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  // The DNS lookup of the guard does not see the signal: the race bounds it too.
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  try {
    return await Promise.race([request(base, path, schema, signal), timeout]);
  } catch (error) {
    if (error instanceof ExtensionRegistryError) throw error;
    const reason = signal.aborted
      ? "it did not answer in 10 seconds"
      : scrubSecrets(error instanceof Error ? error.message : String(error));
    throw new ExtensionRegistryError(
      "registry_unavailable",
      `The extension registry is unavailable: ${reason}.`,
    );
  }
}

export async function listRegistryExtensions(
  query: RegistryListExtensionsQuery,
): Promise<RegistryExtensionSummary[]> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return (await registryGet(`?${params}`, RegistryExtensionListResponseSchema)).extensions;
}

export function getRegistryExtension(name: string): Promise<RegistryExtensionDetail> {
  return registryGet(
    `/${name}`,
    RegistryExtensionDetailSchema.refine((detail) => detail.name === name, "another extension"),
  );
}

/** The manifest and files of one version. The caller checks the content hash. */
export function getRegistryExtensionVersion(
  name: string,
  version: string,
): Promise<RegistryExtensionVersionResponse> {
  return registryGet(
    `/${name}/versions/${encodeURIComponent(version)}`,
    RegistryExtensionVersionResponseSchema.refine(
      ({ manifest }) => manifest.name === name && manifest.version === version,
      "another extension or version",
    ),
  );
}
