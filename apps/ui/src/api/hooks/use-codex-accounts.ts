import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCanRequest } from "../../lib/use-can";
import { api } from "../client";
import { LIVE_POLL_MS } from "./live-poll";
import { refreshCredentialQueries } from "./use-pool-keys";

export const CODEX_ACCOUNTS_QUERY_KEY = ["codex-accounts"] as const;

/**
 * The stored ChatGPT accounts, sorted by slot. Polls at `LIVE_POLL_MS`.
 * The read needs `config.read.secrets`: without it there is no request, and
 * no cached answer either.
 */
export function useCodexAccounts(options: { enabled?: boolean } = {}) {
  const allowed = useCanRequest("config.read.secrets");
  const query = useQuery({
    queryKey: CODEX_ACCOUNTS_QUERY_KEY,
    enabled: (options.enabled ?? true) && allowed,
    queryFn: () => api.fetchCodexAccounts(),
    refetchInterval: LIVE_POLL_MS,
    // A persisted snapshot can be stale: confirm the list with the server.
    refetchOnMount: "always",
    select: (data) => data.accounts,
  });
  return allowed ? query : { ...query, data: undefined };
}

/** Delete one ChatGPT account slot. The cache takes the accounts that are left. */
export function useRemoveCodexAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (slot: number) => api.removeCodexAccount(slot),
    onMutate: () => queryClient.cancelQueries({ queryKey: CODEX_ACCOUNTS_QUERY_KEY }),
    onSuccess: (response) => queryClient.setQueryData(CODEX_ACCOUNTS_QUERY_KEY, response),
    onSettled: () => refreshCredentialQueries(queryClient, CODEX_ACCOUNTS_QUERY_KEY),
  });
}
