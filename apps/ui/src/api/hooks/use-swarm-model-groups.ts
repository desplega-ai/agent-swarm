import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";

/** Model groups from `GET /api/model-groups`: named, ordered lists of model profiles. */
export function useSwarmModelGroups() {
  return useQuery({
    queryKey: ["model-groups", "list"],
    queryFn: async () => (await api.fetchSwarmModelGroups()).groups,
    staleTime: 30 * 1000,
  });
}

/**
 * Refresh the groups, plus the profiles: a group member blocks a profile
 * delete. On settle, since an edit is two calls and the first may have landed.
 */
function useModelGroupInvalidator() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["model-groups"] });
    void queryClient.invalidateQueries({ queryKey: ["model-profiles"] });
  };
}

export interface ModelGroupSave {
  /** True: `POST` a new group. False: change only the fields given. */
  create: boolean;
  name: string;
  description?: string | null;
  members?: string[];
}

/** Create a group, or change an existing group's members and description. */
export function useSaveModelGroup() {
  const invalidate = useModelGroupInvalidator();
  return useMutation({
    mutationFn: async ({ create, name, description, members }: ModelGroupSave) => {
      if (create) {
        await api.createModelGroup({
          name,
          description: description ?? null,
          members: members ?? [],
        });
        return;
      }
      // Members first: a seed reset then never shows the default description on old members.
      if (members) await api.setModelGroupMembers(name, members);
      if (description !== undefined) await api.updateModelGroupDescription(name, description);
    },
    onSettled: () => invalidate(),
  });
}

export function useDeleteModelGroup() {
  const invalidate = useModelGroupInvalidator();
  return useMutation({
    mutationFn: (name: string) => api.deleteModelGroup(name),
    onSuccess: () => invalidate(),
  });
}
