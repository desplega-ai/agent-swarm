import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type {
  Extension,
  ExtensionInstallInput,
  ExtensionPatchInput,
  RestoreAssetRequest,
} from "@/api/types";
import { api, ExtensionRestoreError } from "../client";
import { useInvalidateAssets } from "./use-assets";

/** Run-log tail refresh cadence while the detail page is mounted. */
const RUNS_REFETCH_MS = 10_000;

/** One list for every extension. The detail sheet filters it by extension. */
const REPLACED_ASSETS_KEY = ["extension-replaced-assets"] as const;

export function useExtensions() {
  return useQuery({
    queryKey: ["extensions"],
    queryFn: () => api.fetchExtensions(),
  });
}

/**
 * Per-extension queries take `enabled: false` to stop fetching and polling
 * while keeping the cache key, so a closing sheet can still render the last
 * data without refetching (or re-creating) a removed query.
 */
interface ExtensionQueryOptions {
  enabled?: boolean;
}

export function useExtension(
  id: string | undefined,
  { enabled = true }: ExtensionQueryOptions = {},
) {
  return useQuery({
    queryKey: ["extension", id],
    queryFn: () => api.fetchExtension(id as string),
    enabled: enabled && !!id,
  });
}

export function useExtensionVersions(
  id: string | undefined,
  { enabled = true }: ExtensionQueryOptions = {},
) {
  return useQuery({
    queryKey: ["extension-versions", id],
    queryFn: () => api.fetchExtensionVersions(id as string),
    enabled: enabled && !!id,
  });
}

export function useExtensionRuns(
  id: string | undefined,
  { enabled = true, limit = 50 }: ExtensionQueryOptions & { limit?: number } = {},
) {
  return useQuery({
    queryKey: ["extension-runs", id, limit],
    queryFn: () => api.fetchExtensionRuns(id as string, limit),
    enabled: enabled && !!id,
    refetchInterval: RUNS_REFETCH_MS,
  });
}

/**
 * Cancel the in-flight fetches and pending retries of one extension's per-id
 * queries. `enabled: false` only stops new fetches: a retained observer keeps
 * an already-failing fetch retrying. A removed query is not re-created.
 */
export function useCancelExtensionRequests() {
  const queryClient = useQueryClient();
  return useCallback(
    (id: string) => {
      void queryClient.cancelQueries({ queryKey: ["extension", id] });
      void queryClient.cancelQueries({ queryKey: ["extension-versions", id] });
      void queryClient.cancelQueries({ queryKey: ["extension-runs", id] });
    },
    [queryClient],
  );
}

export function useExtensionTypeDefs() {
  return useQuery({
    queryKey: ["extension-type-defs"],
    queryFn: () => api.fetchExtensionTypeDefs(),
    // The generated `swarm-extension.d.ts` is baked into the server binary, so
    // it only changes on deploy — never poll it.
    staleTime: 60_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
}

/**
 * User copies that replace built-in assets. Gate the call on the API version:
 * older servers do not serve the route.
 */
export function useReplacedAssets({ enabled = true }: ExtensionQueryOptions = {}) {
  return useQuery({
    queryKey: REPLACED_ASSETS_KEY,
    queryFn: () => api.fetchReplacedAssets(),
    // Edits on any of the four asset pages can change the review revision.
    staleTime: 0,
    enabled,
  });
}

/** Predefined bundles from `templates/extensions/`, each with its installed state. */
export function useExtensionCatalog() {
  return useQuery({
    queryKey: ["extension-catalog"],
    queryFn: () => api.fetchExtensionCatalog(),
  });
}

/**
 * Invalidate every query that reads an extension after a write. The catalog
 * carries each template's installed state, so it is refreshed on every write.
 */
function useExtensionInvalidator() {
  const queryClient = useQueryClient();
  const invalidateAssets = useInvalidateAssets();
  return (id?: string) => {
    invalidateAssets();
    void queryClient.invalidateQueries({ queryKey: ["extensions"] });
    void queryClient.invalidateQueries({ queryKey: ["extension-catalog"] });
    // A lifecycle write can change the active package, so every review revision can change.
    void queryClient.invalidateQueries({ queryKey: REPLACED_ASSETS_KEY });
    if (id) {
      void queryClient.invalidateQueries({ queryKey: ["extension", id] });
      void queryClient.invalidateQueries({ queryKey: ["extension-versions", id] });
      void queryClient.invalidateQueries({ queryKey: ["extension-runs", id] });
    }
  };
}

export function useInstallExtension() {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: (input: ExtensionInstallInput) => api.installExtension(input),
    onSuccess: (result) => invalidate(result.extension.id),
  });
}

export function useDeleteExtension(id: string) {
  const invalidate = useExtensionInvalidator();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.deleteExtension(id),
    onSuccess: () => {
      // Drop the card now: the list refetch below can be slow, and until it
      // lands the grid would still render the deleted card.
      queryClient.setQueryData<Extension[]>(["extensions"], (list) =>
        list?.filter((extension) => extension.id !== id),
      );
      invalidate();
      // The record is gone; drop its per-id caches instead of refetching a 404.
      queryClient.removeQueries({ queryKey: ["extension", id] });
      queryClient.removeQueries({ queryKey: ["extension-versions", id] });
      queryClient.removeQueries({ queryKey: ["extension-runs", id] });
    },
  });
}

export function usePatchExtension(id: string) {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: (input: ExtensionPatchInput) => api.patchExtension(id, input),
    onSuccess: () => invalidate(id),
  });
}

export function useEnableExtension(id: string) {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: () => api.enableExtension(id),
    onSuccess: () => invalidate(id),
  });
}

export function useDisableExtension(id: string) {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: () => api.disableExtension(id),
    onSuccess: () => invalidate(id),
  });
}

export function useActivateExtensionVersion(id: string) {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: (version: number) => api.activateExtensionVersion(id, version),
    onSuccess: () => invalidate(id),
  });
}

/**
 * Restore the reviewed extension version of one replaced asset. Success and a
 * stale review (409) both refresh the replaced list, the extension and the
 * asset queries, so the page shows the current state and a fresh revision.
 */
export function useRestoreExtensionAsset(extensionId: string) {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: (input: RestoreAssetRequest) => api.restoreExtensionAsset(extensionId, input),
    onSuccess: () => invalidate(extensionId),
    onError: (error) => {
      if (error instanceof ExtensionRestoreError && error.status === 409) invalidate(extensionId);
    },
  });
}
