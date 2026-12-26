import { notifyManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type {
  Extension,
  ExtensionCatalogItem,
  ExtensionInstallInput,
  ExtensionInstallSource,
  ExtensionPatchInput,
  ExtensionRuntimeGrantsChange,
} from "@/api/types";
import { api } from "../client";

/** Run-log tail refresh cadence while the detail page is mounted. */
const RUNS_REFETCH_MS = 10_000;

export function useExtensions({ enabled = true }: ExtensionQueryOptions = {}) {
  return useQuery({
    queryKey: ["extensions"],
    queryFn: () => api.fetchExtensions(),
    enabled,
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
    // A setup moves on its own: the Lead asks, a person answers, a sweep cancels.
    refetchInterval: (query) => (query.state.data?.setupState ? RUNS_REFETCH_MS : false),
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

/** Predefined bundles from `templates/extensions/`, each with its installed state. */
export function useExtensionCatalog() {
  return useQuery({
    queryKey: ["extension-catalog"],
    queryFn: () => api.fetchExtensionCatalog(),
  });
}

/** Each refresh asks a remote service, so its answer stays fresh longer than the default. */
const REGISTRY_STALE_MS = 60_000;

/** The extensions of the remote registry. A registry that is down can take 10 s to say so. */
export function useExtensionRegistry({ enabled = true }: ExtensionQueryOptions = {}) {
  return useQuery({
    queryKey: ["extension-registry"],
    queryFn: () => api.fetchExtensionRegistry(),
    enabled,
    staleTime: REGISTRY_STALE_MS,
    retry: false,
  });
}

/** One extension of the remote registry. `null` data: the registry does not have it. */
export function useRegistryExtension(
  name: string | undefined,
  { enabled = true }: ExtensionQueryOptions = {},
) {
  return useQuery({
    queryKey: ["extension-registry", name],
    queryFn: () => api.fetchRegistryExtension(name as string),
    enabled: enabled && !!name,
    staleTime: REGISTRY_STALE_MS,
    retry: false,
  });
}

/** The files of one registry version. The hash names the content, so it never goes stale. */
export function useRegistryExtensionContent(registry: ExtensionInstallSource["registry"]) {
  return useQuery({
    queryKey: ["extension-registry", registry?.name, registry],
    queryFn: () => api.fetchRegistryExtensionContent(registry!),
    enabled: !!registry,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
}

/**
 * Invalidate every query that reads an extension after a write. The catalog
 * carries each template's installed state, so it is refreshed on every write.
 */
function useExtensionInvalidator() {
  const queryClient = useQueryClient();
  return (id?: string) => {
    void queryClient.invalidateQueries({ queryKey: ["extensions"] });
    void queryClient.invalidateQueries({ queryKey: ["extension-catalog"] });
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
      // The catalog names the installation too: a page that reads it would ask for a 404.
      queryClient.setQueryData<ExtensionCatalogItem[]>(["extension-catalog"], (list) =>
        list?.map((item) => (item.installed?.id === id ? { ...item, installed: null } : item)),
      );
      invalidate();
      // The record is gone; drop its per-id caches instead of refetching a 404. Only after the
      // lists above redraw the page: a part that still shows the extension and redraws first
      // would create the removed query again and ask for the 404.
      notifyManager.schedule(() => {
        queryClient.removeQueries({ queryKey: ["extension", id] });
        queryClient.removeQueries({ queryKey: ["extension-versions", id] });
        queryClient.removeQueries({ queryKey: ["extension-runs", id] });
      });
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

export function useRunExtensionSetup(id: string) {
  const invalidate = useExtensionInvalidator();
  return useMutation({
    mutationFn: () => api.runExtensionSetup(id),
    // Also on a refusal: the page shows a state that changed meanwhile.
    onSettled: () => invalidate(id),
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
    mutationFn: ({ version, force = false }: { version: number; force?: boolean }) =>
      api.activateExtensionVersion(id, version, force),
    onSuccess: () => invalidate(id),
  });
}

/**
 * Add and remove runtime grants of one stored version. Admin only. A grant change shows in the
 * extension detail (`runtimeOperations`) and in its run log. The mutation resolves after that
 * refetch, so a caller that clears its draft on success shows the saved grants at once.
 */
export function useChangeExtensionRuntimeGrants(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ExtensionRuntimeGrantsChange) =>
      api.changeExtensionRuntimeGrants(id, input),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["extension", id] }),
        queryClient.invalidateQueries({ queryKey: ["extension-runs", id] }),
      ]),
  });
}
