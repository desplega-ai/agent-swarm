import { agentFsTraceHeaders } from "../otel";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * `fetchImpl`, with the active trace on the request to agent-fs. A redirect can name
 * another host, and fetch would send the trace headers there, so a redirected request
 * goes out again without them.
 * shortcut: a stream body cannot be sent twice, buffer it when an upload route redirects.
 */
export async function agentFsFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const trace = Object.entries(agentFsTraceHeaders());
  if (trace.length === 0) return fetchImpl(url, init);
  const headers = new Headers(init.headers);
  for (const [name, value] of trace) headers.set(name, value);
  const response = await fetchImpl(url, { ...init, headers, redirect: "manual" });
  if (!REDIRECT_STATUSES.has(response.status)) return response;
  await response.body?.cancel();
  return fetchImpl(url, init);
}
