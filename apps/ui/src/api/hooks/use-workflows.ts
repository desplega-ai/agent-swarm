import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type { Workflow } from "../types";
import { LIVE_POLL_MS } from "./live-poll";
import { invalidateStatusQuery } from "./status-query";

export function useWorkflows() {
  return useQuery({
    queryKey: ["workflows"],
    queryFn: () => api.fetchWorkflows(),
    select: (data) => data.workflows,
  });
}

export function useScheduleBoundWorkflows(
  scheduleId: string | undefined,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["workflows", "by-schedule", scheduleId ?? null],
    queryFn: () => api.fetchWorkflows({ scheduleId: scheduleId as string }),
    select: (data) => data.workflows,
    enabled: !!scheduleId && (options?.enabled ?? true),
  });
}

/** Pass `refetchInterval` on the workflow page, which reloads on a new revision; name readers don't. */
export function useWorkflow(id: string, options?: { refetchInterval?: number }) {
  return useQuery({
    queryKey: ["workflow", id],
    queryFn: () => api.fetchWorkflow(id),
    enabled: !!id,
    refetchInterval: options?.refetchInterval ?? false,
  });
}

export function useWorkflowRuns(
  workflowId: string,
  page: { limit: number; offset: number; scheduleId?: string },
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["workflow-runs", workflowId, page.limit, page.offset, page.scheduleId ?? null],
    queryFn: () => api.fetchWorkflowRuns(workflowId, page),
    enabled: !!workflowId && (options?.enabled ?? true),
    refetchInterval: LIVE_POLL_MS,
    // Keep the current rows on screen while the next page loads.
    placeholderData: keepPreviousData,
  });
}

export function useMultiWorkflowRuns(
  workflowIds: string[],
  options: { scheduleId?: string; limit: number; enabled?: boolean },
) {
  const keyIds = [...workflowIds].sort().join(",");
  return useQuery({
    queryKey: ["workflow-runs", "multi", keyIds, options.scheduleId ?? null, options.limit],
    queryFn: () =>
      api.fetchMultiWorkflowRuns(workflowIds, {
        scheduleId: options.scheduleId as string,
        limit: options.limit,
      }),
    enabled: workflowIds.length > 0 && !!options.scheduleId && (options.enabled ?? true),
    refetchInterval: LIVE_POLL_MS,
    placeholderData: keepPreviousData,
  });
}

/**
 * The runs of every workflow, one read per workflow. Only for the open Runs
 * tab, and not polled: a refresh costs 100+ requests on a large swarm.
 */
export function useAllWorkflowRuns(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["workflow-runs-all"],
    queryFn: () => api.fetchAllWorkflowRuns(),
    enabled: options?.enabled ?? true,
  });
}

export function useWorkflowRun(id: string) {
  return useQuery({
    queryKey: ["workflow-run", id],
    queryFn: () => api.fetchWorkflowRun(id),
    enabled: !!id,
    refetchInterval: LIVE_POLL_MS,
  });
}

/**
 * `useWorkflowRun` without the run `context` and step inputs, for views that show statuses.
 * Its own cache key, so a slim entry never serves the run page, which reads step inputs.
 */
export function useWorkflowRunSlim(id: string) {
  return useQuery({
    queryKey: ["workflow-run", id, "slim"],
    queryFn: () => api.fetchWorkflowRunSlim(id),
    enabled: !!id,
    refetchInterval: LIVE_POLL_MS,
  });
}

export function useUpdateWorkflow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      data,
    }: {
      id: string;
      data: Partial<{
        name: string;
        description: string;
        enabled: boolean;
        params: Record<string, unknown>;
        // null = clear the schema, object = set/replace, undefined/omitted = unchanged.
        // Mirrors the backend semantics shared by PUT and PATCH.
        triggerSchema: Record<string, unknown> | null;
      }>;
    }) => api.updateWorkflow(id, data),
    onSuccess: (workflow, variables) => {
      queryClient.setQueryData<Workflow>(["workflow", variables.id], (current) =>
        current ? { ...current, ...workflow, definition: current.definition } : current,
      );
      queryClient.invalidateQueries({ queryKey: ["workflows"] });
      queryClient.invalidateQueries({ queryKey: ["workflow"] });
      void queryClient.invalidateQueries({ queryKey: ["extension"] });
      void queryClient.invalidateQueries({ queryKey: ["extension-replaced-assets"] });
      void invalidateStatusQuery(queryClient);
    },
  });
}

export function useDeleteWorkflow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteWorkflow(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["workflows"] });
      void queryClient.invalidateQueries({ queryKey: ["extension"] });
      void queryClient.invalidateQueries({ queryKey: ["extension-replaced-assets"] });
      void invalidateStatusQuery(queryClient);
    },
  });
}

export function useTriggerWorkflow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, triggerData }: { id: string; triggerData?: Record<string, unknown> }) =>
      api.triggerWorkflow(id, triggerData),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["workflow-runs"] });
      queryClient.invalidateQueries({ queryKey: ["workflow-runs-all"] });
    },
  });
}

export function useWorkflowVersions(workflowId: string) {
  return useQuery({
    queryKey: ["workflow-versions", workflowId],
    queryFn: () => api.fetchWorkflowVersions(workflowId),
    enabled: !!workflowId,
  });
}

/** Every executor type, so a graph can read each node's `mode` from one query. */
export function useExecutorTypes() {
  return useQuery({
    queryKey: ["executor-types"],
    queryFn: () => api.fetchExecutorTypes(),
    staleTime: 60_000, // schemas don't change at runtime
  });
}

export function useExecutorType(type: string) {
  return useQuery({
    queryKey: ["executor-type", type],
    queryFn: () => api.fetchExecutorType(type),
    enabled: !!type,
    staleTime: 60_000, // schemas don't change at runtime
  });
}

export function useRetryWorkflowRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.retryWorkflowRun(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["workflow-runs"] });
      queryClient.invalidateQueries({ queryKey: ["workflow-runs-all"] });
      queryClient.invalidateQueries({ queryKey: ["workflow-run"] });
    },
  });
}
