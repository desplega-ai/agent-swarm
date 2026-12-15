import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type { AgentProfileUpdateInput } from "../types";

/**
 * Reusable agent profiles (`/api/agent-profiles`): templates for future workers.
 * A live worker's own files go through `useUpdateAgentProfile` in `use-agents.ts`,
 * so `api/hooks/index.ts` does not re-export this module. Import it by path.
 */

export const AGENT_PROFILES_KEY = ["agent-profiles"] as const;
export const AGENT_PROFILE_KEY = ["agent-profile"] as const;

/** Refresh the profile list, each preview, and the worker picker. */
export function useAgentProfilesInvalidator() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: AGENT_PROFILES_KEY });
    void queryClient.invalidateQueries({ queryKey: AGENT_PROFILE_KEY });
    void queryClient.invalidateQueries({ queryKey: ["agents"] });
  };
}

export function useAgentProfiles(enabled = true) {
  return useQuery({
    queryKey: AGENT_PROFILES_KEY,
    queryFn: () => api.fetchAgentProfiles(),
    enabled,
  });
}

export function useAgentProfile(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: [...AGENT_PROFILE_KEY, id],
    queryFn: () => api.fetchAgentProfileRecord(id as string),
    enabled: enabled && !!id,
  });
}

export function useUpdateAgentProfile() {
  const invalidate = useAgentProfilesInvalidator();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: AgentProfileUpdateInput }) =>
      api.patchAgentProfileRecord(id, input),
    onSettled: invalidate,
  });
}

export function useDeleteAgentProfile() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, revision }: { id: string; revision: number }) =>
      api.deleteAgentProfileRecord(id, revision),
    onSuccess: (_, { id }) => {
      // The detail sheet still observes this key during its closing animation.
      void queryClient.invalidateQueries({
        queryKey: [...AGENT_PROFILE_KEY, id],
        refetchType: "none",
      });
      void queryClient.invalidateQueries({ queryKey: AGENT_PROFILES_KEY });
    },
    onError: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: [...AGENT_PROFILE_KEY, id] });
    },
  });
}
