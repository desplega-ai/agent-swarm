export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The full request URL for a configured server, or null when the value is not
 * usable. The credential is sent to this URL, so it must be https (http only for
 * loopback, for local development) and carry no userinfo, query, or fragment.
 */
export function systemOneEndpointFromBase(base: string, path: string): string | null {
  let url: URL;
  try {
    url = new URL(base.trim());
  } catch {
    return null;
  }
  const secure = url.protocol === "https:";
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${path}`;
}
