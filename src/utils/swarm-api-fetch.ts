/**
 * Shared fetch path for CLI requests to the swarm API.
 *
 * When the swarm API sits behind an identity proxy, a laptop CLI command must
 * prove the user's identity to the proxy before the request reaches the API.
 * Set AGENT_SWARM_API_HEADERS to a JSON object of header name to string value,
 * and every swarm API request from the covered commands sends those headers.
 *
 * Rules:
 *   - Variable not set or blank: the request init is returned unchanged.
 *   - Invalid value: an ApiHeadersError. Its message names the variable and the
 *     expected shape, and never contains any part of the value.
 *   - An extra header must not replace a header the CLI sets itself: that is an
 *     ApiHeadersError, not a silent drop.
 *   - The extra headers go only to the configured API origin (scheme + host + port).
 *   - A request that carries them uses `redirect: "manual"`, so they never
 *     follow a 3xx response to another host.
 */

type EnvLike = Record<string, string | undefined>;

export const API_HEADERS_ENV = "AGENT_SWARM_API_HEADERS";

/**
 * Headers the CLI sets itself on the covered swarm API requests (lowercase).
 * `host`, `cookie` and `content-length` come from the request itself or from
 * the browser that `ui-dev` proxies.
 */
export const CLI_SET_HEADERS = [
  "authorization",
  "content-type",
  "x-swarm-user-id",
  "cookie",
  "host",
  "content-length",
] as const;

const EXPECTED_SHAPE = `${API_HEADERS_ENV} must be a JSON object of header name to string value, for example {"x-proxy-token":"<token>"}`;

// RFC 9110 token characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// A header value must not break the header line.
const BAD_VALUE_CHARS = /[\r\n\0]/;

export class ApiHeadersError extends Error {
  constructor(reason: string) {
    super(`${EXPECTED_SHAPE}: ${reason}`);
    this.name = "ApiHeadersError";
  }
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/**
 * Parse AGENT_SWARM_API_HEADERS. Returns [] when it is not set or blank.
 * Throws ApiHeadersError on any invalid value. Entries are named by position,
 * never by content, so no part of the value reaches a log.
 */
export function readApiHeaders(env: EnvLike = process.env): Array<[string, string]> {
  // Computed key: `bun build --compile` must not inline the build machine's value.
  const raw = env[API_HEADERS_ENV]?.trim() ?? "";
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser message can quote the input, so it is not passed on.
    throw new ApiHeadersError("the value is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiHeadersError(`the value is ${kindOf(parsed)}, not an object`);
  }

  const protectedNames = new Set<string>(CLI_SET_HEADERS);
  const seen = new Set<string>();
  const entries: Array<[string, string]> = [];
  Object.entries(parsed).forEach(([name, value], index) => {
    const entry = `entry ${index + 1}`;
    if (!HEADER_NAME.test(name)) {
      throw new ApiHeadersError(`${entry} has an invalid header name`);
    }
    if (typeof value !== "string") {
      throw new ApiHeadersError(`${entry} has ${kindOf(value)} value, not a string`);
    }
    if (BAD_VALUE_CHARS.test(value)) {
      throw new ApiHeadersError(`${entry} has a value with a line break or NUL character`);
    }
    const lower = name.toLowerCase();
    if (protectedNames.has(lower)) {
      throw new ApiHeadersError(
        `${entry} replaces a header the CLI sets itself (${CLI_SET_HEADERS.join(", ")})`,
      );
    }
    if (seen.has(lower)) {
      throw new ApiHeadersError(`${entry} repeats a header name of an earlier entry`);
    }
    seen.add(lower);
    entries.push([name, value]);
  });
  return entries;
}

function originOf(url: string | URL): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Return the request init for a swarm API request. Adds the extra headers only
 * when the variable is set and `url` has the same origin as `apiUrl`. Throws
 * ApiHeadersError when the variable is invalid or when an extra header names a
 * header that this request already sets.
 */
export function withApiHeaders(
  apiUrl: string,
  url: string | URL,
  init: RequestInit = {},
  env: EnvLike = process.env,
): RequestInit {
  const extra = readApiHeaders(env);
  if (extra.length === 0) return init;
  const apiOrigin = originOf(apiUrl);
  if (!apiOrigin || originOf(url) !== apiOrigin) return init;
  const headers = new Headers(init.headers);
  extra.forEach(([name, value], index) => {
    if (headers.has(name)) {
      throw new ApiHeadersError(
        `entry ${index + 1} replaces a header that this request already sets`,
      );
    }
    headers.set(name, value);
  });
  return { ...init, headers, redirect: "manual" };
}

/** `fetch` for a swarm API request, with the optional extra headers. */
export async function swarmApiFetch(
  apiUrl: string,
  url: string | URL,
  init: RequestInit = {},
  env: EnvLike = process.env,
): Promise<Response> {
  return await fetch(url, withApiHeaders(apiUrl, url, init, env));
}
