import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCanRequest } from "../../lib/use-can";
import { api } from "../client";
import { LIVE_POLL_MS } from "./live-poll";
import { refreshCredentialQueries } from "./use-pool-keys";

export const ANTIGRAVITY_ACCOUNTS_QUERY_KEY = ["antigravity-accounts"] as const;

/**
 * The stored Antigravity Google accounts, sorted by slot.
 * Needs `config.read.secrets`: without it there is no request and no cached answer.
 */
export function useAntigravityAccounts(options: { enabled?: boolean } = {}) {
  const allowed = useCanRequest("config.read.secrets");
  const query = useQuery({
    queryKey: ANTIGRAVITY_ACCOUNTS_QUERY_KEY,
    enabled: (options.enabled ?? true) && allowed,
    queryFn: () => api.fetchAntigravityAccounts(),
    refetchInterval: LIVE_POLL_MS,
    refetchOnMount: "always",
    select: (data) => data.accounts,
  });
  return allowed ? query : { ...query, data: undefined };
}

/** Delete one Antigravity Google account slot. */
export function useRemoveAntigravityAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (slot: number) => api.removeAntigravityAccount(slot),
    onMutate: () => queryClient.cancelQueries({ queryKey: ANTIGRAVITY_ACCOUNTS_QUERY_KEY }),
    onSuccess: (response) => queryClient.setQueryData(ANTIGRAVITY_ACCOUNTS_QUERY_KEY, response),
    onSettled: () => refreshCredentialQueries(queryClient, ANTIGRAVITY_ACCOUNTS_QUERY_KEY),
  });
}
