import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useOptionalCurrentUser } from "@/contexts/current-user-context";
import { approvalPollInterval } from "../../lib/approval-format";
import { api } from "../client";

export interface ApprovalRequestFilters {
  status?: string;
  workflowRunId?: string;
  limit?: number;
}

// The server answers for the picked person, so every key has them: a user switch must not show
// what the last person may see. `userId` is null for a person without an e-mail, `user` is not.
const useViewerId = () => useOptionalCurrentUser()?.user?.id ?? null;

export const approvalRequestKey = (id: string, viewerId: string | null | undefined) =>
  ["approval-request", id, viewerId ?? null] as const;

function approvalRequestOptions(id: string, viewerId: string | null) {
  return {
    queryKey: approvalRequestKey(id, viewerId),
    queryFn: () => api.fetchApprovalRequest(id),
    select: (data: Awaited<ReturnType<typeof api.fetchApprovalRequest>>) => data.approvalRequest,
    enabled: !!id,
    // The app's two retries, but a 403 shows at once.
    retry: (failureCount: number, error: Error & { status?: number }) =>
      error.status !== 403 && failureCount < 2,
  };
}

export function useApprovalRequests(filters?: ApprovalRequestFilters) {
  return useQuery({
    queryKey: ["approval-requests", useViewerId(), filters],
    queryFn: () => api.fetchApprovalRequests(filters),
    select: (data) => data.approvalRequests,
    refetchInterval: 5000,
  });
}

/** The approvals list page's slim rows; shares the `approval-requests` key prefix for invalidation. */
export function useApprovalRequestSummaries(
  filters?: { status?: string; limit?: number },
  options?: { enabled?: boolean; refetchInterval?: number },
) {
  return useQuery({
    queryKey: ["approval-requests", useViewerId(), "slim", filters],
    queryFn: () => api.fetchApprovalRequestSummaries(filters),
    select: (data) => data.approvalRequests,
    refetchInterval: options?.refetchInterval ?? 5000,
    enabled: options?.enabled ?? true,
  });
}

export function useApprovalRequest(id: string) {
  return useQuery({
    ...approvalRequestOptions(id, useViewerId()),
    refetchInterval: 5000,
  });
}

/**
 * One request for an embedded card (the apps `Approval` component). Same cache
 * entry as `useApprovalRequest`, but polling stops once the request resolves.
 */
export function useLiveApprovalRequest(id: string) {
  return useQuery({
    ...approvalRequestOptions(id, useViewerId()),
    refetchInterval: (query) => approvalPollInterval(query.state.data?.approvalRequest.status),
  });
}

/**
 * One request for a session's approval card. No polling: the session detail
 * already polls, and the card refetches once the request leaves its pending
 * list, so N cards never mean N timers.
 */
export function useSessionApprovalRequest(id: string) {
  return useQuery({
    ...approvalRequestOptions(id, useViewerId()),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

export function useRespondToApprovalRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      responses,
      claimedRespondedBy,
    }: {
      id: string;
      responses: Record<string, unknown>;
      /** Unverified display name; the server records the credential's identity. */
      claimedRespondedBy?: string;
    }) => api.respondToApprovalRequest(id, responses, claimedRespondedBy),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["approval-requests"] });
      queryClient.invalidateQueries({ queryKey: ["approval-request"] });
    },
    // Also after a refusal: a teammate answered first, and the inbox must let the item go.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["inbox"] }),
  });
}

export function useCancelApprovalRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason?: string }) =>
      api.cancelApprovalRequest(id, reason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["approval-requests"] });
      queryClient.invalidateQueries({ queryKey: ["approval-request"] });
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["inbox"] }),
  });
}
