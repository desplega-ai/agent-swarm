import type {
  ScriptApiConnectionDescriptor,
  ScriptApiCredentialDescriptor,
  ScriptApiOperationDescriptor,
  ScriptApiParameterDescriptor,
  ScriptApiRegistryClient,
} from "./api-types";
import { postSwarmJson } from "./mcp-client";
import type { SwarmConfig } from "./swarm-config";

type FetchResponse = Awaited<ReturnType<typeof fetch>>;
type TextResponse = {
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

type ScriptApiRawResult = {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  url: string;
  response: FetchResponse;
};

type ScriptApiError = Error & {
  status?: number;
  statusText?: string;
  body?: unknown;
  response?: FetchResponse;
};

function applyTemplate(template: string): [string, string] | null {
  const idx = template.indexOf("=");
  if (idx >= 0) return [template.slice(0, idx), template.slice(idx + 1)];
  const colon = template.indexOf(":");
  if (colon >= 0) return [template.slice(0, colon).trim(), template.slice(colon + 1).trim()];
  return null;
}

function applyCredential(
  credential: ScriptApiCredentialDescriptor | null,
  url: URL,
  headers: Headers,
) {
  if (!credential) return;
  if (credential.headerTemplate) {
    const parsed = applyTemplate(credential.headerTemplate);
    if (parsed) headers.set(parsed[0], parsed[1]);
  }
  if (credential.queryTemplate) {
    const parsed = applyTemplate(credential.queryTemplate);
    if (parsed) url.searchParams.set(parsed[0], parsed[1]);
  }
}

// Top-level keys a ctx.api.<slug>.<op>(args) call may use. Restricted to the
// buckets the operation actually declares — a caller passing an unrecognized
// or misplaced key (e.g. `{ userIds: [...] }` instead of `{ query: { user_ids
// } }`) gets a loud error instead of a silently-ignored filter (see
// validateTopLevelArgs).
function allowedTopLevelKeys(operation: ScriptApiOperationDescriptor): string[] {
  const keys: string[] = [];
  if (operation.parameters.some((p) => p.in === "path")) keys.push("path");
  if (operation.parameters.some((p) => p.in === "query")) keys.push("query");
  if (operation.parameters.some((p) => p.in === "header")) keys.push("header");
  if (operation.hasBody) keys.push("body");
  return keys;
}

function normalizeArgKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function suggestParameterFor(
  operation: ScriptApiOperationDescriptor,
  unknownKey: string,
): ScriptApiParameterDescriptor | undefined {
  const target = normalizeArgKey(unknownKey);
  return operation.parameters.find((param) => normalizeArgKey(param.name) === target);
}

function unknownTopLevelArgsError(
  slug: string,
  operation: ScriptApiOperationDescriptor,
  badKeys: string[],
): Error {
  const allowed = allowedTopLevelKeys(operation);
  const quoted = badKeys.map((key) => `"${key}"`).join(", ");
  const noun = badKeys.length === 1 ? "argument" : "arguments";
  const hints = badKeys
    .map((key) => {
      const suggestion = suggestParameterFor(operation, key);
      return suggestion ? `Did you mean \`${suggestion.in}: { ${suggestion.name}: ... }\`?` : null;
    })
    .filter((hint): hint is string => hint !== null);
  const hintText = hints.length > 0 ? ` ${hints.join(" ")}` : "";
  return new Error(
    `ctx.api.${slug}.${operation.name}: unknown top-level ${noun} ${quoted}.${hintText} Allowed top-level keys: ${allowed.join(", ")}.`,
  );
}

// Unknown top-level keys (e.g. `{ userIds: [...] }` on an operation that only
// declares `query.user_ids`) must fail loudly. Silently dropping them
// previously produced a 200 with an unfiltered superset of rows —
// indistinguishable at the call site from "the filter matched everything".
function validateTopLevelArgs(
  slug: string,
  operation: ScriptApiOperationDescriptor,
  args: Record<string, unknown>,
): void {
  const allowed = new Set(allowedTopLevelKeys(operation));
  const badKeys = Object.keys(args).filter((key) => !allowed.has(key));
  if (badKeys.length > 0) throw unknownTopLevelArgsError(slug, operation, badKeys);
}

function operationUrl(
  baseUrl: string,
  operation: ScriptApiOperationDescriptor,
  args: Record<string, unknown>,
) {
  const pathArgs = (args.path && typeof args.path === "object" ? args.path : {}) as Record<
    string,
    unknown
  >;
  let path = operation.path;
  for (const param of operation.parameters.filter((p) => p.in === "path")) {
    const value = pathArgs[param.name];
    if (value === undefined && param.required)
      throw new Error(`Missing path parameter ${param.name}`);
    path = path.replace(`{${param.name}}`, encodeURIComponent(String(value ?? "")));
  }
  // Spec paths are absolute ("/store/inventory"); resolve them relative to the
  // base URL so a base path prefix like "/api/v3" is preserved.
  const url = new URL(path.replace(/^\/+/, ""), baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const queryArgs = (args.query && typeof args.query === "object" ? args.query : {}) as Record<
    string,
    unknown
  >;
  for (const param of operation.parameters.filter((p) => p.in === "query")) {
    const value = queryArgs[param.name];
    if (value === undefined) {
      if (param.required) throw new Error(`Missing query parameter ${param.name}`);
      continue;
    }
    // OpenAPI default for query params is style: form, explode: true — repeat
    // the param once per array element rather than comma-joining (comma-join
    // only "looks" correct for single-element arrays).
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(param.name, String(item));
    } else {
      url.searchParams.set(param.name, String(value));
    }
  }
  return url;
}

function graphqlErrorMessage(errors: unknown): string {
  if (!Array.isArray(errors)) return JSON.stringify(errors);
  return errors
    .map((error) => {
      if (error && typeof error === "object" && "message" in error) {
        return String((error as { message: unknown }).message);
      }
      return JSON.stringify(error);
    })
    .join("; ");
}

function isRawOptions(value: unknown): value is { raw: true } {
  return Boolean(value && typeof value === "object" && (value as { raw?: unknown }).raw === true);
}

function headersRecord(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

function rawResult(response: FetchResponse): ScriptApiRawResult {
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    headers: headersRecord(response.headers),
    url: response.url,
    response,
  };
}

async function parseResponseBody(response: TextResponse): Promise<unknown> {
  const text = await response.text();
  if (!text) return "";
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

async function throwApiResponseError(
  slug: string,
  operationName: string,
  response: FetchResponse,
): Promise<never> {
  const error = new Error(
    `ctx.api.${slug}.${operationName} failed with ${response.status}`,
  ) as ScriptApiError;
  error.status = response.status;
  error.statusText = response.statusText;
  error.response = response;
  try {
    error.body = await parseResponseBody(response.clone());
  } catch {
    error.body = undefined;
  }
  throw error;
}

export function createApiRegistryClient(
  descriptors: ScriptApiConnectionDescriptor[] = [],
  options: { fetch?: typeof fetch; swarmConfig?: SwarmConfig } = {},
): ScriptApiRegistryClient {
  const fetchImpl = options.fetch ?? fetch;
  const registry: ScriptApiRegistryClient = {};
  for (const descriptor of descriptors) {
    const client: ScriptApiRegistryClient[string] = {};
    if (descriptor.kind === "sql") {
      const { slug, connectionId } = descriptor;
      client.query = async (sql, params) => {
        if (!options.swarmConfig) throw new Error(`ctx.api.${slug}.query needs swarm config`);
        const path = `/api/script-connections/${encodeURIComponent(connectionId)}/sql-query`;
        const body = { sql, params };
        const data = await postSwarmJson(options.swarmConfig, path, body, `ctx.api.${slug}.query`);
        return { rows: data.rows, rowCount: data.rowCount, truncated: data.truncated };
      };
      registry[slug] = client;
      continue;
    }
    if (descriptor.kind === "graphql") {
      client.graphql = async (query, variables) => {
        if (typeof query !== "string") {
          throw new Error(`ctx.api.${descriptor.slug}.graphql query must be a string`);
        }
        const url = new URL(descriptor.baseUrl);
        const headers = new Headers({ "content-type": "application/json" });
        applyCredential(descriptor.credential, url, headers);
        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ query, variables }),
        });
        if (!response.ok) {
          throw new Error(`ctx.api.${descriptor.slug}.graphql failed with ${response.status}`);
        }
        const body = (await response.json()) as unknown;
        if (body && typeof body === "object") {
          const record = body as { data?: unknown; errors?: unknown };
          if (
            Array.isArray(record.errors) &&
            record.errors.length > 0 &&
            (record.data === undefined || record.data === null)
          ) {
            throw new Error(
              `ctx.api.${descriptor.slug}.graphql failed: ${graphqlErrorMessage(record.errors)}`,
            );
          }
          if ("data" in record) return record.data;
        }
        return body;
      };
      registry[descriptor.slug] = client;
      continue;
    }

    for (const operation of descriptor.operations) {
      client[operation.name] = async (rawArgs = {}, options?: unknown) => {
        const raw = isRawOptions(options);
        const args = rawArgs as Record<string, unknown>;
        validateTopLevelArgs(descriptor.slug, operation, args);
        const url = operationUrl(descriptor.baseUrl, operation, args);
        const headers = new Headers();
        const headerArgs = (
          args.header && typeof args.header === "object" ? args.header : {}
        ) as Record<string, unknown>;
        for (const param of operation.parameters.filter((p) => p.in === "header")) {
          const value = headerArgs[param.name];
          if (value === undefined) {
            if (param.required) throw new Error(`Missing header parameter ${param.name}`);
            continue;
          }
          if (Array.isArray(value)) {
            for (const item of value) headers.append(param.name, String(item));
          } else {
            headers.set(param.name, String(value));
          }
        }

        applyCredential(descriptor.credential, url, headers);

        const init: RequestInit = { method: operation.method, headers };
        // Guard against stored runtimes generated before hasBody excluded
        // GET/HEAD — fetch() throws on GET/HEAD requests with a body.
        const methodAllowsBody = !["GET", "HEAD"].includes(operation.method.toUpperCase());
        if (operation.hasBody && methodAllowsBody) {
          headers.set("content-type", headers.get("content-type") ?? "application/json");
          init.body = JSON.stringify(args.body ?? null);
        }
        const response = await fetchImpl(url, init);
        if (raw) return rawResult(response);
        if (!response.ok) {
          await throwApiResponseError(descriptor.slug, operation.name, response);
        }
        const contentType = response.headers.get("content-type") ?? "";
        return contentType.includes("application/json") ? response.json() : response.text();
      };
    }
    registry[descriptor.slug] = client;
  }
  return registry;
}
