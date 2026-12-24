import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type { ExtensionAssetKind } from "../types";

/** The list and detail queries of each asset kind that an extension can manage. */
const ASSET_QUERY_KEYS: Record<ExtensionAssetKind, string[]> = {
  script: ["scripts", "script"],
  schedule: ["scheduled-tasks", "scheduled-task"],
  workflow: ["workflows", "workflow"],
  skill: ["skills", "skill", "agent-skills"],
  page: ["pages", "page", "page-meta"],
  app: ["apps", "app"],
};

/**
 * Detach an asset from the extension that manages it. Refreshes that kind's
 * lists and pages, and the extension pages, which list the asset's state.
 */
export function useDetachAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, id }: { kind: ExtensionAssetKind; id: string }) =>
      api.detachAsset(kind, id),
    onSuccess: (_result, { kind }) => {
      for (const key of ASSET_QUERY_KEYS[kind]) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
      void queryClient.invalidateQueries({ queryKey: ["extension"] });
    },
  });
}
