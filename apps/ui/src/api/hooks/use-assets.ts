import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type { AssetForkKind } from "../types";

/** Extension lifecycle writes and forks can change ownership and dependency status. */
export function useInvalidateAssets() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of [
      "scripts",
      "script",
      "scheduled-tasks",
      "scheduled-task",
      "workflows",
      "workflow",
      "skills",
      "skill",
      "agent-skills",
      "skill-files",
      "skill-file",
      "agent-profiles",
      "agent-profile",
    ]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}

export function useForkAsset() {
  const invalidateAssets = useInvalidateAssets();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, id, name }: { kind: AssetForkKind; id: string; name: string }) =>
      api.forkAsset(kind, id, name),
    onSuccess: () => {
      invalidateAssets();
      void queryClient.invalidateQueries({ queryKey: ["extension"] });
    },
  });
}
