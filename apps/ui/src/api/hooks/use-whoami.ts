/**
 * DES-771: resolve the principal behind the configured bearer.
 *
 * Enabled only when the configured API key looks like a user-bound `aswt_`
 * token (embedded dashboards) — operator-key tabs keep the localStorage
 * identity picker. `api.whoami()` resolves `null` strictly on 404 (older
 * server, no such route); transient/network/auth failures throw so
 * react-query retries them, and the caller stays locked throughout.
 *
 * The query key carries the apiUrl plus a one-way id of the key
 * (`whoamiQueryKey`), so a persisted cache entry from one connection or token
 * can't answer for another, without ever writing the raw token into the
 * persisted query cache.
 */

import { useQuery } from "@tanstack/react-query";
import { useConfig } from "@/hooks/use-config";
import { whoamiQueryKey } from "../access-rejection";
import { api } from "../client";

export { whoamiQueryKey };

/**
 * `refreshOnLoad`: fetch once on mount even when the persisted copy is still
 * fresh. `CurrentUserProvider` sets it, because a page redirect waits for an
 * answer from this page load.
 */
export function useWhoami(enabled: boolean, { refreshOnLoad = false } = {}) {
  const { config } = useConfig();
  return useQuery({
    queryKey: whoamiQueryKey(config.apiUrl, config.apiKey),
    // The request uses the connection the key names, never the stored one:
    // a pending or switched connection must not cache its answer here.
    queryFn: () => api.whoami({ apiUrl: config.apiUrl, apiKey: config.apiKey }),
    enabled,
    // The token→user binding is fixed for the life of the tab, but its role
    // is not: refetch on focus (at most once a minute) so a promotion or a
    // demotion shows up without a reload. No polling.
    staleTime: 60_000,
    refetchOnMount: refreshOnLoad ? "always" : true,
    refetchOnWindowFocus: true,
    refetchInterval: false,
  });
}
