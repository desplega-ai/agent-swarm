/**
 * Identity (Phase 2 ≥1.76.0) — react-query bindings for the new `users` table.
 *
 * Step-9 (Phase 064 ≥1.80.0): extended with the operator People-page
 * surface — detail fetch, PATCH, identity link/unlink, paginated events,
 * merge, and the kv-backed unmapped triage queue.
 *
 * Soft-degrade: callers must wrap usage of these hooks in
 * `useFeatureGate("1.76.0")` so older API servers (which 404 these endpoints)
 * don't render the identity surface.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type {
  CreateInviteInput,
  CreateUserInput,
  ResolveUnmappedInput,
  UnmappedIdentityRef,
  UpdateUserInput,
  UserIdentity,
} from "../types";

/** The one poll of the user directory, run by `CurrentUserProvider`: people change rarely. */
export const USERS_POLL_MS = 60_000;

/**
 * The user directory. No poll of its own: every reader shares the cache that
 * `CurrentUserProvider` polls, so N readers never mean N timers.
 */
export function useUsers(opts?: {
  recentEvents?: number;
  enabled?: boolean;
  refetchInterval?: number;
}) {
  return useQuery({
    queryKey: ["users", { recentEvents: opts?.recentEvents ?? null }],
    queryFn: () => api.listUsers({ recentEvents: opts?.recentEvents }),
    refetchInterval: opts?.refetchInterval ?? false,
    // DES-771: token-bound tabs resolve identity from /api/whoami and never
    // need the full user directory — callers disable the poll entirely.
    enabled: opts?.enabled ?? true,
  });
}

export function useUser(id: string | undefined, opts?: { recentEvents?: number }) {
  return useQuery({
    queryKey: ["user", id, { recentEvents: opts?.recentEvents ?? null }],
    queryFn: () => api.getUser(id!, opts),
    enabled: !!id,
    refetchInterval: 5000,
  });
}

export function useCreateUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateUserInput) => api.createUser(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["unmapped"] });
    },
  });
}

export function useUpdateUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: UpdateUserInput }) => api.updateUser(id, data),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", id] });
      queryClient.invalidateQueries({ queryKey: ["user-events", id] });
    },
  });
}

/**
 * Queues background user deletion (`DELETE /api/users/{id}`, 202).
 * Identities and credentials clear immediately and the user disappears from `/api/users`.
 */
export function useDeleteUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteUser(id),
    onSuccess: (job, id) => {
      // A retried failed delete reuses the same job id, so replace the cached
      // failed state immediately to resume polling in useUserMergeJob.
      queryClient.setQueryData(["user-merge-job", job.id], job);
      queryClient.invalidateQueries({ queryKey: ["user-merge-job", job.id] });
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", id] });
      queryClient.invalidateQueries({ queryKey: ["rbac-roles"] });
    },
  });
}

export function useMintUserToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, label }: { id: string; label?: string | null }) =>
      api.mintUserToken(id, label),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", id] });
      queryClient.invalidateQueries({ queryKey: ["user-events", id] });
    },
  });
}

export function useRevokeUserToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, tokenId }: { id: string; tokenId: string }) =>
      api.revokeUserToken(id, tokenId),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", id] });
      queryClient.invalidateQueries({ queryKey: ["user-events", id] });
    },
  });
}

export function useAddUserIdentity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, identity }: { id: string; identity: UserIdentity }) =>
      api.addUserIdentity(id, identity),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", id] });
      queryClient.invalidateQueries({ queryKey: ["user-events", id] });
    },
  });
}

export function useRemoveUserIdentity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, kind, externalId }: { id: string; kind: string; externalId: string }) =>
      api.removeUserIdentity(id, kind, externalId),
    onSuccess: (_data, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", id] });
      queryClient.invalidateQueries({ queryKey: ["user-events", id] });
    },
  });
}

export function useUserEvents(id: string | undefined, opts?: { limit?: number }) {
  return useQuery({
    queryKey: ["user-events", id, opts?.limit ?? null],
    queryFn: () => api.listUserEvents(id!, opts),
    enabled: !!id,
    refetchInterval: 5000,
  });
}

/**
 * Queues the merge. The server answers 202 with a job: identities and aliases
 * moved at once, the attribution rewrite and the source deletion run in the
 * background. Follow it with `useUserMergeJob(job.id)`.
 */
export function useMergeUsers() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ targetId, sourceUserId }: { targetId: string; sourceUserId: string }) =>
      api.mergeUsers(targetId, sourceUserId),
    onSuccess: (job, { targetId, sourceUserId }) => {
      queryClient.setQueryData(["user-merge-job", job.id], job);
      queryClient.invalidateQueries({ queryKey: ["user-merge-job", job.id] });
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["user", targetId] });
      queryClient.invalidateQueries({ queryKey: ["user", sourceUserId] });
      queryClient.invalidateQueries({ queryKey: ["user-events", targetId] });
    },
  });
}

/** Polls a merge job every second until it is done or failed. */
export function useUserMergeJob(jobId: string | null | undefined) {
  return useQuery({
    queryKey: ["user-merge-job", jobId],
    queryFn: () => api.getUserMergeJob(jobId!),
    enabled: !!jobId,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "done" || status === "failed" ? false : 1000;
    },
  });
}

export function useUnmapped(opts?: {
  kind?: string;
  limit?: number;
  dismissed?: boolean;
  includeBots?: boolean;
}) {
  return useQuery({
    queryKey: [
      "unmapped",
      opts?.kind ?? "all",
      opts?.limit ?? null,
      opts?.dismissed ?? false,
      opts?.includeBots ?? false,
    ],
    queryFn: () => api.listUnmapped(opts),
    refetchInterval: 5000,
  });
}

export function useResolveUnmapped() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      kind,
      externalId,
      body,
    }: {
      kind: string;
      externalId: string;
      body: ResolveUnmappedInput;
    }) => api.resolveUnmapped(kind, externalId, body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
      queryClient.invalidateQueries({ queryKey: ["unmapped"] });
    },
  });
}

/** Dismiss (hide + stop recording, links nothing) or restore unmapped identities. */
export function useSetUnmappedDismissed() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      action,
      identities,
    }: {
      action: "dismiss" | "restore";
      identities: UnmappedIdentityRef[];
    }) => api.setUnmappedDismissed(action, identities),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["unmapped"] });
    },
  });
}

/**
 * `POST /api/invites`. Gate the entry points with `useInvitesSupport()`. The
 * result's `inviteUrl` is shown once: it is never cached in a query.
 */
export function useCreateInvite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateInviteInput) => api.createInvite(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["users"] });
    },
  });
}
