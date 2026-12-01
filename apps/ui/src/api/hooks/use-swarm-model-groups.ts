import { useQuery } from "@tanstack/react-query";
import { api } from "../client";

/** Model groups from `GET /api/model-groups`: named, ordered lists of model profiles. */
export function useSwarmModelGroups() {
  return useQuery({
    queryKey: ["model-groups", "list"],
    queryFn: async () => (await api.fetchSwarmModelGroups()).groups,
    staleTime: 30 * 1000,
  });
}
